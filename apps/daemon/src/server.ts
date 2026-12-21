import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { z } from 'zod'
import { adapters } from '@codenix/adapters'
import {
  BindSession,
  CreateCheckpoint,
  CreateTask,
  CreateVerification,
  CreateWorkspace,
  HandoffImportRequest,
  HandoffTarget,
  HandoffValidateRequest,
  HookEnvelope,
  HostAgent,
  IncidentAction,
  SetRecovery,
  WrapResult,
  type ApiError,
  type TaskDetail,
  type VerificationReport,
} from '@codenix/contracts'
import { MAX_MODEL_CALLS_PER_TASK, FixtureProvider, FireworksProvider, type CaseProvider, type SuggestionProvider } from '@codenix/nexus'
import { homePaths, Store, type DaemonInfo } from '@codenix/storage'
import { csrfFor, hashToken, Pairing, same, secureHome } from './auth'
import { Checkpoints } from './checkpoints'
import { Detector } from './detect'
import { HttpError, notFound } from './errors'
import { inspectRepo, listFiles, resolveBase } from './git'
import { HandoffService } from './handoff'
import { Ingest } from './ingest'
import { Recovery } from './recovery'
import { Replays } from './replay'
import { Streams } from './sse'
import { Suggestions } from './suggest'
import { Verifications } from './verify'

export const VERSION = '0.1.1'
const RETENTION_DAYS = 7
const COOKIE = 'codenix_session'

export type DaemonOptions = { home: string; port: number; webRoot?: string; now?: () => Date }
export type Daemon = { port: number; url: string; store: Store; close: () => Promise<void> }

type Principal = 'api' | 'bridge' | 'browser'
declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal
    browserToken?: string
  }
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const tokens = secureHome(options.home)
  const paths = homePaths(options.home)
  await refuseSecondWriter(paths.daemon)

  const now = options.now ?? (() => new Date())
  const store = new Store(paths.db, { now })
  // Pairing codes live in memory, so sign-in belongs to one daemon boot. Drop any former sessions
  // now so a stale browser cookie cannot look signed in after a restart.
  store.clearBrowserSessions()
  const streams = new Streams(store)
  const checkpoints = new Checkpoints(store, options.home, now, randomUUID)
  // Finish or discard anything a crash interrupted before serving.
  checkpoints.recover()
  const detector = new Detector(store, now, randomUUID)
  const handoff = new HandoffService(store, now, randomUUID, checkpoints)

  // F03: the Fireworks client only when a server-only key is configured; otherwise a labeled fixture.
  const apiKey = process.env.FIREWORKS_API_KEY?.trim()
  const active = { taskId: '' }
  const base = apiKey
    ? new FireworksProvider({
        apiKey,
        onAttempt: () => {
          if (active.taskId) store.recordModelCall(active.taskId)
        },
        remainingCalls: () => MAX_MODEL_CALLS_PER_TASK - (active.taskId ? store.countModelCalls(active.taskId) : 0),
      })
    : new FixtureProvider()
  const provider: SuggestionProvider & CaseProvider = {
    source: base.source,
    label: base.label,
    live: base.live,
    suggest: (facts: Parameters<SuggestionProvider['suggest']>[0], signal?: AbortSignal) => {
      active.taskId = store.incident(facts.incident.id)?.taskId ?? ''
      return base.suggest(facts, signal)
    },
    generateCase: (criterion: Parameters<CaseProvider['generateCase']>[0], api: Parameters<CaseProvider['generateCase']>[1], signal?: AbortSignal) =>
      base.generateCase(criterion, api, signal),
  }
  const suggestions = new Suggestions(store, now, randomUUID, provider)
  // Set after Recovery exists; verification results reach the controller through this holder.
  const recoveryHolder: { onVerification?: (report: VerificationReport, interventionId?: string) => void } = {}
  const verifications = new Verifications(
    store,
    now,
    randomUUID,
    provider,
    (id) => streams.notify(id),
    (report, interventionId) => recoveryHolder.onVerification?.(report, interventionId),
    (taskId) => {
      active.taskId = taskId
    },
  )
  const recovery = new Recovery(
    store,
    now,
    randomUUID,
    suggestions,
    { start: (taskId, input) => verifications.start(taskId, input) },
    (id) => streams.notify(id),
    { name: provider.source, label: provider.label, live: provider.live },
    (taskId) => {
      checkpoints.create(taskId, 'pre-intervention')
    },
  )
  const ingest = new Ingest(store, options.home, (id) => streams.notify(id), detector, {
    onIncidentOpened: (taskId) => {
      checkpoints.create(taskId, 'incident')
    },
    onIncident: (incidentId) => recovery.onIncident(incidentId),
    onStop: (task, sessionId, event) => recovery.onStop(task, sessionId, event),
    onStart: (agent, task, sessionId, event) => handoff.startupContext(agent, task.id, sessionId, event),
    onEvent: (taskId, sessionId, event) => recovery.onEvent(taskId, sessionId, event),
  })
  // Restart safety: expire stale deliveries and restore counters from storage; never resend.
  recovery.recoverAll()
  recoveryHolder.onVerification = (report, interventionId) => {
    recovery.onVerification(report, interventionId)
    // F04: a checkpoint is taken when a verification finishes, whatever its verdict.
    const task = store.task(report.taskId)
    if (task && !task.replay && report.state !== 'running') {
      try {
        checkpoints.create(task.id, 'verification')
      } catch (error) {
        console.error('Checkpoint after verification failed:', error)
      }
    }
  }
  const replays = new Replays(store, (id) => streams.notify(id))
  const pairing = new Pairing(store)
  const prune = () => store.prune(new Date(now().getTime() - RETENTION_DAYS * 86_400_000).toISOString())
  prune()
  ingest.drainGaps()

  const app = Fastify({ bodyLimit: 1024 * 1024, genReqId: () => randomUUID(), forceCloseConnections: true })
  secure(app, tokens, store)
  routes(app, { store, streams, ingest, replays, pairing, checkpoints, handoff, suggestions, verifications, recovery })
  if (options.webRoot && existsSync(options.webRoot)) await app.register(fastifyStatic, { root: options.webRoot })

  try {
    await app.listen({ host: '127.0.0.1', port: options.port })
  } catch (error) {
    store.close()
    throw error
  }
  const { port } = app.server.address() as AddressInfo
  const info: DaemonInfo = { port, pid: process.pid, startedAt: new Date().toISOString() }
  writeFileSync(paths.daemon, JSON.stringify(info), { mode: 0o600 })
  const pruneTimer = setInterval(prune, 3600_000)

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    store,
    close: async () => {
      clearInterval(pruneTimer)
      replays.stop()
      streams.closeAll()
      await app.close()
      rmSync(paths.daemon, { force: true })
      store.close()
    },
  }
}

async function refuseSecondWriter(file: string) {
  if (!existsSync(file)) return
  try {
    const { port } = JSON.parse(readFileSync(file, 'utf8')) as DaemonInfo
    const res = await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(1000) })
    if (((await res.json()) as { name?: string }).name !== 'codenix') return
  } catch {
    return // Left over from a crash.
  }
  throw new Error('Codenix is already running for this data directory.')
}

function cookie(request: FastifyRequest): string | undefined {
  return request.headers.cookie?.split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1)
}

function secure(app: FastifyInstance, tokens: { api: string; bridge: string }, store: Store) {
  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin',
    })
    // Host and Origin checks stop other websites from reaching this port, including by DNS rebinding.
    const { port } = app.server.address() as AddressInfo
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`]
    const { host, origin } = request.headers
    if (!host || !hosts.includes(host)) throw new HttpError(403, 'bad_host', 'Unexpected Host header.')
    if (origin !== undefined && origin !== `http://${host}`) throw new HttpError(403, 'bad_origin', 'Cross-origin requests are not allowed.')

    const route = request.routeOptions.url ?? ''
    if (!route.startsWith('/v1/')) return
    reply.header('cache-control', 'no-store')
    if (route === '/v1/health' || route === '/v1/session') return

    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
    const browser = cookie(request)
    if (bearer && same(bearer, tokens.bridge)) request.principal = 'bridge'
    else if (bearer && same(bearer, tokens.api)) request.principal = 'api'
    else if (!bearer && browser && store.hasBrowserSession(hashToken(browser))) {
      request.principal = 'browser'
      request.browserToken = browser
    } else {
      // Drop a stale cookie so the browser stops presenting a session from a former daemon boot.
      if (browser) reply.header('set-cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`)
      throw new HttpError(401, 'unauthenticated', 'Run "codenix open" and enter the code it prints.')
    }

    if ((request.principal === 'bridge') !== (route === '/v1/hooks/:adapter')) {
      throw new HttpError(403, 'forbidden', 'This credential cannot use that route.')
    }
    if (request.principal === 'browser' && request.method !== 'GET') {
      const sent = request.headers['x-codenix-csrf']
      if (!origin || typeof sent !== 'string' || !same(sent, csrfFor(request.browserToken!))) {
        throw new HttpError(403, 'bad_csrf', 'Reload the page and try again.')
      }
    }
  })

  app.setErrorHandler((error, request, reply) => {
    const known = error as Error & { status?: number; statusCode?: number; code?: string }
    let status = known.status ?? known.statusCode ?? 500
    let code = known instanceof HttpError ? known.code : 'request_failed'
    let message = known.message
    if (error instanceof z.ZodError) {
      status = 422
      code = 'invalid_input'
      message = error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')
    } else if (status >= 500 && !(known instanceof HttpError)) {
      code = 'internal_error'
      message = 'Codenix hit an unexpected error. Details are in the daemon output.'
      console.error(`[${request.id}]`, known.stack)
    }
    const body: ApiError = { error: { code, message, requestId: request.id } }
    void reply.status(status).send(body)
  })
  app.setNotFoundHandler(() => {
    throw notFound('That address')
  })
}

type Services = {
  store: Store
  streams: Streams
  ingest: Ingest
  replays: Replays
  pairing: Pairing
  checkpoints: Checkpoints
  handoff: HandoffService
  suggestions: Suggestions
  verifications: Verifications
  recovery: Recovery
}

function routes(app: FastifyInstance, { store, streams, ingest, replays, pairing, checkpoints, handoff, suggestions, verifications, recovery }: Services) {
  const IdParam = z.object({ id: z.uuid() })
  const taskOf = (request: FastifyRequest) => {
    const task = store.task(IdParam.parse(request.params).id)
    if (!task) throw notFound('That task')
    return task
  }

  app.get('/v1/health', () => ({ name: 'codenix', version: VERSION }))

  // Sign-in
  app.post('/v1/pairing', () => pairing.issue())
  app.post('/v1/session', (request, reply) => {
    const { code } = z.object({ code: z.string().max(50) }).parse(request.body)
    const session = pairing.redeem(code)
    if (!session) throw new HttpError(401, 'bad_code', 'That code is wrong or has expired. Run "codenix open" for a new one.')
    reply.header('set-cookie', `${COOKIE}=${session.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${session.maxAge}`)
    return { csrf: csrfFor(session.token) }
  })
  app.get('/v1/me', (request) => ({ csrf: request.browserToken ? csrfFor(request.browserToken) : null, version: VERSION }))
  app.post('/v1/sign-out', (request, reply) => {
    if (request.browserToken) store.deleteBrowserSession(hashToken(request.browserToken))
    return reply.header('set-cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`).status(204).send()
  })

  // Agent events
  app.post('/v1/hooks/:adapter', (request) => {
    const { adapter } = z.object({ adapter: HostAgent }).parse(request.params)
    return ingest.hook(adapter, HookEnvelope.parse(request.body))
  })

  // Workspaces
  app.get('/v1/workspaces', () => ({
    workspaces: store.workspaces().map((w) => ({ ...w, pending: store.pending(w.id) })),
  }))
  app.post('/v1/workspaces', async (request) => {
    const { path } = CreateWorkspace.parse(request.body)
    return store.upsertWorkspace(await inspectRepo(path))
  })
  app.post('/v1/workspaces/:id/preview', async (request) => {
    const workspace = store.workspace(IdParam.parse(request.params).id)
    if (!workspace) throw notFound('That workspace')
    const { scope } = CreateTask.pick({ scope: true }).parse(request.body)
    const { files, withheld } = await listFiles(workspace.root, scope)
    return { count: files.length, files: files.slice(0, 500), withheld }
  })

  // Tasks
  app.get('/v1/tasks', () => ({ tasks: store.tasks() }))
  app.post('/v1/tasks', async (request, reply) => {
    const input = CreateTask.parse(request.body)
    const workspace = store.workspace(input.workspaceId)
    if (!workspace || workspace.repoId === 'replay') throw notFound('That workspace')
    const { files } = await listFiles(workspace.root, input.scope)
    if (files.length === 0) throw new HttpError(422, 'empty_scope', 'No files match that scope.')
    const { baseSha, branch } = await resolveBase(workspace.root, input.base)
    const task = store.createTask({ ...input, baseSha, branch, replay: false })
    // F04: a checkpoint is taken at task start, from stored facts.
    checkpoints.create(task.id, 'task.start')
    return reply.status(201).send(task)
  })
  app.get('/v1/tasks/:id', (request): TaskDetail => {
    const task = taskOf(request)
    return { task, workspace: store.workspace(task.workspaceId)!, sessions: store.sessions(task.id), pending: store.pending(task.workspaceId) }
  })
  app.post('/v1/tasks/:id/close', (request) => {
    const task = taskOf(request)
    store.closeTask(task.id)
    streams.notify(task.id)
    return store.task(task.id)
  })
  app.delete('/v1/tasks/:id', (request, reply) => {
    const task = taskOf(request)
    store.deleteTask(task.id)
    checkpoints.remove(task.id)
    streams.notify(task.id)
    return reply.status(204).send()
  })
  app.post('/v1/sessions/bind', (request) => {
    const { pendingId, taskId } = BindSession.parse(request.body)
    return ingest.bind(pendingId, taskId)
  })

  // Activity
  app.get('/v1/tasks/:id/history', (request) => {
    const task = taskOf(request)
    const query = z
      .object({
        before: z.coerce.number().int().positive().default(Number.MAX_SAFE_INTEGER),
        limit: z.coerce.number().int().min(1).max(500).default(100),
        session: z.uuid().optional(),
      })
      .parse(request.query)
    return { events: store.eventsBefore(task.id, query.before, query.limit, query.session), lastSeq: task.lastSeq }
  })
  app.get('/v1/tasks/:id/events', (request, reply) => {
    const task = taskOf(request)
    const cursor = z.coerce.number().int().nonnegative().default(0)
    const { after } = z.object({ after: cursor }).parse(request.query)
    // On reconnect the browser repeats the original URL, so its newer Last-Event-ID wins.
    const last = request.headers['last-event-id']
    reply.hijack()
    streams.connect(task.id, last === undefined ? after : cursor.catch(after).parse(last), reply.raw)
  })

  // Incidents (F02)
  app.get('/v1/tasks/:id/incidents', (request) => {
    const task = taskOf(request)
    return { incidents: store.incidents(task.id) }
  })
  app.get('/v1/incidents/:id', (request) => {
    const incident = store.incident(IdParam.parse(request.params).id)
    if (!incident) throw notFound('That incident')
    return { incident, evidence: store.eventsByIds(incident.evidenceIds) }
  })
  app.post('/v1/incidents/:id/actions', async (request, reply) => {
    const incident = store.incident(IdParam.parse(request.params).id)
    if (!incident) throw notFound('That incident')
    const { action } = IncidentAction.parse(request.body)
    if (action === 'dismiss') {
      store.dismissIncident(incident.id)
      streams.notify(incident.taskId)
      return store.incident(incident.id)
    }
    if (action === 'mute') {
      store.muteSignature(incident.sessionId, incident.signature)
      streams.notify(incident.taskId)
      return store.incident(incident.id)
    }
    if (action === 'suggest') {
      // F03: one validated suggestion, cached per approved input digest and prompt version.
      const suggestion = await suggestions.request(incident)
      streams.notify(incident.taskId)
      return reply.status(201).send(suggestion)
    }
    if (action === 'send') {
      // F08: queue the validated instruction for the next eligible Stop event.
      const intervention = await recovery.send(incident.id)
      streams.notify(incident.taskId)
      return reply.status(201).send(intervention)
    }
    if (action === 'cancel') {
      return recovery.cancel(incident.taskId)
    }
    throw new HttpError(503, 'not_built', 'That incident action is not available.')
  })
  app.get('/v1/incidents/:id/suggestions', (request) => {
    const incident = store.incident(IdParam.parse(request.params).id)
    if (!incident) throw notFound('That incident')
    return { suggestions: store.suggestions(incident.id) }
  })

  // Checkpoints (F04)
  app.get('/v1/tasks/:id/checkpoints', (request) => {
    const task = taskOf(request)
    return { checkpoints: checkpoints.list(task.id) }
  })
  app.post('/v1/tasks/:id/checkpoints', (request, reply) => {
    const task = taskOf(request)
    CreateCheckpoint.parse(request.body ?? {})
    const view = checkpoints.create(task.id, 'manual')
    streams.notify(task.id)
    return reply.status(201).send(view)
  })
  app.get('/v1/checkpoints/:id', (request) => checkpoints.view(IdParam.parse(request.params).id))
  app.get('/v1/checkpoints/:id/export', (request, reply) => {
    const { id } = IdParam.parse(request.params)
    const { format } = z.object({ format: z.enum(['md', 'json']).default('md') }).parse(request.query)
    const text = checkpoints.export(id, format)
    return reply
      .header('content-type', format === 'md' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="checkpoint-${id.slice(0, 8)}.${format}"`)
      .send(text)
  })

  // Handoff (F05)
  app.get('/v1/tasks/:id/handoff/preview', (request) => {
    const task = taskOf(request)
    const { to } = HandoffTarget.parse(request.query)
    return handoff.preview(task.id, to)
  })
  app.post('/v1/tasks/:id/handoff', (request, reply) => {
    const task = taskOf(request)
    const { to } = HandoffTarget.parse(request.body)
    const exported = handoff.exportBundle(task.id, to)
    streams.notify(task.id)
    return reply.status(201).send(exported)
  })
  app.get('/v1/tasks/:id/handoffs', (request) => {
    const task = taskOf(request)
    return { handoffs: store.handoffs(task.id) }
  })
  app.post('/v1/handoff/preview', async (request) => {
    const { text, repo } = HandoffValidateRequest.parse(request.body)
    return handoff.validate(text, repo)
  })
  app.post('/v1/handoff/import', async (request, reply) => {
    const { text, repo } = HandoffImportRequest.parse(request.body)
    const result = await handoff.import(text, repo)
    streams.notify(result.taskId)
    return reply.status(201).send(result)
  })

  // Verification (F06/F07)
  app.post('/v1/tasks/:id/verifications', async (request, reply) => {
    const task = taskOf(request)
    const input = CreateVerification.parse(request.body ?? {})
    const report = await verifications.start(task.id, input)
    streams.notify(task.id)
    return reply.status(202).send(report)
  })
  app.get('/v1/tasks/:id/verifications', (request) => {
    const task = taskOf(request)
    return { verifications: verifications.list(task.id) }
  })
  app.get('/v1/verifications/:id', (request) => verifications.view(IdParam.parse(request.params).id))
  app.get('/v1/verifications/:id/export', (request, reply) => {
    const { id } = IdParam.parse(request.params)
    const { format } = z.object({ format: z.enum(['md', 'json']).default('md') }).parse(request.query)
    const text = format === 'md' ? verifications.markdown(id) : JSON.stringify(verifications.view(id), null, 2)
    return reply
      .header('content-type', format === 'md' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="verification-${id.slice(0, 8)}.${format}"`)
      .send(text)
  })

  // Recovery (F08)
  app.get('/v1/tasks/:id/recovery', (request) => recovery.status(taskOf(request).id))
  app.post('/v1/tasks/:id/recovery', (request) => {
    const task = taskOf(request)
    const { mode, confirmedScope } = SetRecovery.parse(request.body)
    return recovery.setMode(task.id, mode, confirmedScope)
  })
  app.post('/v1/tasks/:id/recovery/cancel', (request) => recovery.cancel(taskOf(request).id))

  // Approved test wrapper: real exit status for agents whose shell results carry none (F09)
  app.post('/v1/wrap', (request) => {
    const input = WrapResult.parse(request.body)
    return ingest.wrap(input.agent, input.cwd, input.command, input.exitCode, input.output)
  })

  // Agents and sample data
  app.get('/v1/agents', () => ({
    agents: Object.values(adapters).map((a) => ({ agent: a.agent, label: a.label, configPath: a.configPath, ...a.capabilities() })),
  }))
  app.post('/v1/replays', (request, reply) => {
    const { intervalMs } = z.object({ intervalMs: z.number().int().min(0).max(5000).default(700) }).parse(request.body ?? {})
    return reply.status(201).send({ taskId: replays.start(intervalMs) })
  })
}
