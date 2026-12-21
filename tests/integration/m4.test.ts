// T03/T08: suggestions and the recovery controller, driven through the real hook bridge,
// plus the codenix test wrapper that gives Codex shell results an exit status.
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { EventV1, Intervention, RecoveryStatus, SuggestionRecord, Task, TaskDetail, Workspace } from '@codenix/contracts'
import { runnerStatus } from '@codenix/runner'
import { startDaemon, type Daemon } from '@codenix/daemon'

const ready = await runnerStatus()
const BRIDGE = resolve('apps/cli/dist/codenix-hook.mjs')
const CLI = resolve('apps/cli/dist/codenix.mjs')
const cart = new URL('../../fixtures/cart/', import.meta.url)
let dir: string
let home: string
let repo: string
let daemon: Daemon
let clock: number
let hadKey: string | undefined
const NOW = Date.parse('2026-12-18T11:00:00.000Z')

beforeEach(async () => {
  hadKey = process.env.FIREWORKS_API_KEY
  delete process.env.FIREWORKS_API_KEY
  dir = mkdtempSync(join(tmpdir(), 'codenix-m4-'))
  home = join(dir, 'home')
  repo = join(dir, 'cart repo')
  mkdirSync(repo)
  cpSync(new URL('src', cart), join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'test'))
  cpSync(new URL('test/cart.test.ts', cart), join(repo, 'test/cart.test.ts'))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' })
  git('init', '-b', 'main')
  git('add', '.')
  git('commit', '-m', 'base')
  clock = NOW
  daemon = await startDaemon({ home, port: 0, now: () => new Date(clock) })
})
afterEach(async () => {
  await daemon.close().catch(() => {})
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})
afterAll(() => {
  if (hadKey !== undefined) process.env.FIREWORKS_API_KEY = hadKey
})

const token = () => readFileSync(join(home, 'api.token'), 'utf8')
const advance = (ms: number) => (clock += ms)

async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown) {
  const res = await fetch(daemon.url + path, {
    method,
    headers: { authorization: `Bearer ${token()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T }
}

async function newTask() {
  const { body: ws } = await call<Workspace>('POST', '/v1/workspaces', { path: repo })
  const { body: task } = await call<Task>('POST', '/v1/tasks', {
    workspaceId: ws.id,
    objective: 'Clear the cart total and badge',
    criteria: ['Total is zero', 'Badge is zero'],
    scope: ['src', 'test'],
  })
  return { ws, task }
}

function hook(agent: 'claude' | 'codex', input: unknown): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [BRIDGE, agent, '--home', home])
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('close', (code) => done({ stdout, stderr, code }))
    child.stdin.end(JSON.stringify(input))
  })
}

const raw = (event: string, extra: object = {}, session = 's1') => ({ session_id: session, cwd: repo, hook_event_name: event, ...extra })
const DEFAULT_ERROR = 'Exit code 1\nAssertionError: expected 1200 to be +0\n at test/cart.test.ts:12:5'
const COMMAND = 'pnpm vitest run test/cart.test.ts'

const fail = (id: string, opts: { error?: string; session?: string; command?: string } = {}) =>
  hook('claude', raw('PostToolUseFailure', { tool_name: 'Bash', tool_use_id: id, tool_input: { command: opts.command ?? COMMAND }, error: opts.error ?? DEFAULT_ERROR }, opts.session ?? 's1'))
const edit = (id: string, path = 'src/cart.ts', session = 's1') =>
  hook('claude', raw('PostToolUse', { tool_name: 'Edit', tool_use_id: id, tool_input: { file_path: join(repo, path) } }, session))
const start = (session = 's1') => hook('claude', raw('SessionStart', { source: 'startup' }, session))
const stop = (opts: { active?: boolean; session?: string } = {}) =>
  hook('claude', raw('Stop', ...(opts.active ? [{ stop_hook_active: true }] : [{}]), opts.session ?? 's1'))

async function waitFor<T>(check: () => Promise<T | undefined>, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for a state')
    await new Promise((r) => setTimeout(r, 100))
  }
}

const recovery = (taskId: string) => call<RecoveryStatus>('GET', `/v1/tasks/${taskId}/recovery`)
const activeOf = async (taskId: string) => (await recovery(taskId)).body.active
const interventionOf = async (taskId: string) => (await recovery(taskId)).body.interventions[0] ?? null
const events = async (task: Task) => (await call<{ events: EventV1[] }>('GET', `/v1/tasks/${task.id}/history`)).body.events

async function enableAutomatic(taskId: string) {
  const res = await call<RecoveryStatus>('POST', `/v1/tasks/${taskId}/recovery`, { mode: 'automatic', confirmedScope: ['src'] })
  expect(res.status).toBe(200)
  expect(res.body.mode).toBe('automatic')
}

let attemptSeq = 0
async function openIncident(taskId: string, opts: { error?: string; session?: string; command?: string } = {}) {
  await start(opts.session ?? 's1')
  // Fresh tool ids every time: a repeated delivery of the same id is deduplicated by design.
  const base = `f${++attemptSeq}`
  await fail(`${base}1`, opts)
  await fail(`${base}2`, opts)
  await fail(`${base}3`, opts)
  return waitFor(async () => {
    const { body } = await call<{ incidents: { id: string; status: string; operation: string }[] }>('GET', `/v1/tasks/${taskId}/incidents`)
    return body.incidents.find((i) => i.status === 'open')
  })
}

describe('F03 suggestions in assisted mode', () => {
  it('returns a labeled fixture suggestion that cites real evidence, and queues it for the next Stop', async () => {
    const { task } = await newTask()
    const incident = await openIncident(task.id)

    const suggested = await call<SuggestionRecord>('POST', `/v1/incidents/${incident.id}/actions`, { action: 'suggest' })
    expect(suggested.status).toBe(201)
    expect(suggested.body).toMatchObject({ source: 'fixture', status: 'ready' })
    expect(suggested.body.payload.checkId).toBe('c1')
    expect(suggested.body.payload.evidenceIds).toHaveLength(3)
    expect(suggested.body.note).toContain('no model was involved')
    // Cached by input digest: a second request returns the same record, not a new one.
    const again = await call<SuggestionRecord>('POST', `/v1/incidents/${incident.id}/actions`, { action: 'suggest' })
    expect(again.body.id).toBe(suggested.body.id)

    const sent = await call<Intervention>('POST', `/v1/incidents/${incident.id}/actions`, { action: 'send' })
    expect(sent.status).toBe(201)
    expect(sent.body.state).toBe('ready')

    // The developer-queued instruction is delivered at the next eligible Stop.
    const delivered = await stop()
    expect(delivered.stdout.trim()).not.toBe('')
    const response = JSON.parse(delivered.stdout.trim()) as { decision: string; reason: string }
    expect(response.decision).toBe('block')
    expect(response.reason).toContain('Codenix recovery instruction')
    expect(response.reason).toContain('Total is zero')
    expect(await activeOf(task.id)).toMatchObject({ state: 'issued' })
  })

  it('offers the approved files when the failing command names none', async () => {
    const { task } = await newTask()
    const incident = await openIncident(task.id, { command: 'npm run check', error: 'Exit code 1\nAssertionError: expected 1200 to be 0' })
    const suggested = await call<SuggestionRecord>('POST', `/v1/incidents/${incident.id}/actions`, { action: 'suggest' })
    expect(suggested.status).toBe(201)
    expect(suggested.body.payload.affectedPaths).toEqual(['src/cart.ts', 'test/cart.test.ts'])
  })
})

describe('F08 recovery controller', () => {
  it('delivers exactly one corrective instruction per incident and never blocks twice', async () => {
    const { task } = await newTask()
    await enableAutomatic(task.id)
    const incident = await openIncident(task.id)

    const prepared = await waitFor(async () => (await activeOf(task.id))?.state === 'ready' ? (await activeOf(task.id))! : undefined)
    expect(prepared).toMatchObject({ state: 'ready', incidentId: incident.id })
    const status = (await recovery(task.id)).body
    expect(status.provider).toMatchObject({ name: 'fixture', live: false })
    expect(status.usedThisTask).toBe(1)

    // An eligible Stop: the bridge prints the host's own continuation protocol.
    const first = await stop()
    const response = JSON.parse(first.stdout.trim()) as { decision: string; reason: string }
    expect(response.decision).toBe('block')
    expect(response.reason).toContain('Codenix recovery instruction')
    expect(response.reason.length).toBeLessThanOrEqual(900)
    expect(await activeOf(task.id)).toMatchObject({ state: 'issued', deliveredAt: expect.any(String) })

    // A duplicate Stop in the same prompt is neutral: no second instruction, ever.
    const second = await stop()
    expect(second.stdout.trim()).toBe('')
    expect(await interventionOf(task.id)).toMatchObject({ state: 'needs_review' })
    expect((await recovery(task.id)).body.usedThisTask).toBe(1)
  })

  it('observes the corrective turn, verifies it, and reports needs_review without change', async () => {
    const { task } = await newTask()
    await enableAutomatic(task.id)
    const incident = await openIncident(task.id)
    await waitFor(async () => (await activeOf(task.id))?.state === 'ready' ? 1 : undefined)

    await stop()
    expect(await activeOf(task.id)).toMatchObject({ state: 'issued' })

    // The agent edits a file, then stops again: the edits are verified on a snapshot.
    await edit('e1')
    expect(await activeOf(task.id)).toMatchObject({ state: 'observing' })
    await stop({ active: true })
    const verified = await waitFor(async () => {
      const i = await interventionOf(task.id)
      return i && i.state !== 'verifying' && i.state !== 'observing' ? i : undefined
    }, 180_000)
    // The fixture cart is still buggy, so the honest outcome is review, not recovery.
    expect(verified.state).toBe('needs_review')
    expect(verified.verificationId).toBeTruthy()
    expect(verified.note).toMatch(/verification ended|could not run/i)
    expect((await recovery(task.id)).body.mode).toBe('automatic')
    expect((await recovery(task.id)).body.usedThisTask).toBe(1)
    // The incident stays open: a message alone never counts as recovery.
    const { body } = await call<{ incidents: { id: string; status: string }[] }>('GET', `/v1/tasks/${task.id}/incidents`)
    expect(body.incidents.find((i) => i.id === incident.id)!.status).toBe('open')
  }, 240_000)

  it('stops at its limit when there is no progress', async () => {
    const { task } = await newTask()
    await enableAutomatic(task.id)

    const first = await openIncident(task.id, { error: DEFAULT_ERROR })
    await waitFor(async () => (await activeOf(task.id))?.state === 'ready' ? 1 : undefined)
    await stop()
    await stop()
    expect(await interventionOf(task.id)).toMatchObject({ state: 'needs_review' })

    const second = await openIncident(task.id, { error: 'Exit code 1\nAssertionError: expected 1 to be +0\n at test/cart.test.ts:30:5' })
    expect(second.id).not.toBe(first.id)
    await waitFor(async () => (await activeOf(task.id))?.state === 'ready' ? 1 : undefined)
    await stop()
    await stop()
    expect((await recovery(task.id)).body.usedThisTask).toBe(2)

    // Budget exhausted: a third incident gets no intervention at all.
    const third = await openIncident(task.id, { error: 'Exit code 1\nAssertionError: expected 2 to be +0\n at test/cart.test.ts:40:5' })
    expect(third).toBeTruthy()
    await new Promise((r) => setTimeout(r, 300))
    expect(await activeOf(task.id)).toBeNull()
    const quiet = await stop()
    expect(quiet.stdout.trim()).toBe('')
  })

  it('never re-delivers after a restart, and expires the delivery window', async () => {
    const { task } = await newTask()
    await enableAutomatic(task.id)
    await openIncident(task.id)
    await waitFor(async () => (await activeOf(task.id))?.state === 'ready' ? 1 : undefined)
    await stop()
    expect(await activeOf(task.id)).toMatchObject({ state: 'issued' })

    await daemon.close()
    daemon = await startDaemon({ home, port: 0, now: () => new Date(clock) })
    // The claim survived the restart and is never replayed.
    expect(await activeOf(task.id)).toMatchObject({ state: 'issued' })

    advance(121_000)
    const expired = await waitFor(async () => {
      const i = await interventionOf(task.id)
      return i && i.state === 'needs_review' ? i : undefined
    })
    expect(expired.note).toContain('delivery window expired')
    const quiet = await stop()
    expect(quiet.stdout.trim()).toBe('')
  })

  it('cancel disables automatic mode and clears pending work', async () => {
    const { task } = await newTask()
    await enableAutomatic(task.id)
    await openIncident(task.id)
    await waitFor(async () => (await activeOf(task.id))?.state === 'ready' ? 1 : undefined)

    const cancelled = await call<RecoveryStatus>('POST', `/v1/tasks/${task.id}/recovery/cancel`)
    expect(cancelled.body.mode).toBe('assisted')
    expect(cancelled.body.active).toBeNull()
    expect(cancelled.body.interventions[0]!.note).toContain('host agent may still be running')

    const quiet = await stop()
    expect(quiet.stdout.trim()).toBe('')
  })

  it('refuses automatic mode without a reviewed scope', async () => {
    const { task } = await newTask()
    const res = await call<{ error: { code: string } }>('POST', `/v1/tasks/${task.id}/recovery`, { mode: 'automatic', confirmedScope: [] })
    expect([res.status, res.body.error.code]).toEqual([422, 'scope_required'])
    const bad = await call<{ error: { code: string } }>('POST', `/v1/tasks/${task.id}/recovery`, { mode: 'automatic', confirmedScope: ['../x'] })
    expect([bad.status, bad.body.error.code]).toEqual([422, 'bad_scope'])
  })
})

describe.skipIf(!ready.ok)(`automatic recovery to a verified result${ready.ok ? '' : ` (skipped: ${ready.reason})`}`, () => {
  it('moves from repeated failure to a delivered instruction, a changed candidate and a verified result', async () => {
    const { task } = await newTask()
    await enableAutomatic(task.id)
    const incident = await openIncident(task.id)
    await waitFor(async () => (await activeOf(task.id))?.state === 'ready' ? 1 : undefined)

    await stop()
    // The agent applies the fix.
    cpSync(new URL('revisions/fixed.ts', cart), join(repo, 'src/cart.ts'))
    await edit('e1')
    expect(await activeOf(task.id)).toMatchObject({ state: 'observing' })
    await stop({ active: true })

    const done = await waitFor(async () => {
      const i = await interventionOf(task.id)
      return i && (i.state === 'verified' || i.state === 'needs_review') ? i : undefined
    }, 240_000)
    expect(done.state).toBe('verified')
    expect(done.note).toContain('Recovered')
    expect(done.verificationId).toBeTruthy()

    const report = (await call<{ verifications: { id: string; verdict: string }[] }>('GET', `/v1/tasks/${task.id}/verifications`)).body.verifications[0]!
    expect(report.verdict).toBe('verified')

    // The incident is resolved by the verified change, not by the message alone.
    const { body } = await call<{ incidents: { id: string; status: string }[] }>('GET', `/v1/tasks/${task.id}/incidents`)
    expect(body.incidents.find((i) => i.id === incident.id)!.status).toBe('resolved')
    expect((await recovery(task.id)).body.usedThisTask).toBe(1)
  }, 300_000)
})

describe('codenix test wrapper (F09: Codex exit status)', () => {
  function cli(args: string[], opts: { cwd?: string } = {}) {
    return new Promise<{ stdout: string; stderr: string; code: number | null }>((done) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, CODENIX_HOME: home }, cwd: opts.cwd ?? repo })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => (stdout += d))
      child.stderr.on('data', (d) => (stderr += d))
      child.on('close', (code) => done({ stdout, stderr, code }))
    })
  }

  it('records the real exit status of a wrapped command against the codex session', async () => {
    const { task } = await newTask()
    await hook('codex', { session_id: 'codex-1', cwd: repo, hook_event_name: 'SessionStart', source: 'startup' })
    const detail = (await call<TaskDetail>('GET', `/v1/tasks/${task.id}`)).body
    expect(detail.sessions.some((s) => s.agent === 'codex')).toBe(true)

    // A script file keeps the wrapped command free of shell quoting.
    writeFileSync(join(repo, 'codenix-check.mjs'), 'console.error("AssertionError: expected 1200 to be +0")\nprocess.exit(3)\n')
    writeFileSync(join(repo, 'codenix-ok.mjs'), 'process.exit(0)\n')

    const failing = await cli(['wrap', '--agent', 'codex', '--', 'node', 'codenix-check.mjs'])
    expect(failing.code).toBe(3)
    expect(failing.stdout).toBe('')
    expect(failing.stderr).toContain('AssertionError')

    const list = await events(task)
    const wrapped = list.findLast((e) => e.tool === 'codenix-wrap')
    expect(wrapped).toMatchObject({ kind: 'tool.end', agent: 'codex', outcome: 'failed', exitCode: 3 })
    expect(wrapped!.note).toContain('codenix test wrapper')
    expect(wrapped!.operation).toContain('node codenix-check.mjs')
    expect(wrapped!.errorExcerpt).toContain('AssertionError')

    // A successful wrapped command is observed as ok.
    const ok = await cli(['wrap', '--agent', 'codex', '--', 'node', 'codenix-ok.mjs'])
    expect(ok.code).toBe(0)
    expect((await events(task)).findLast((e) => e.tool === 'codenix-wrap')).toMatchObject({ outcome: 'ok', exitCode: 0 })

    // Three wrapped failures open an incident for a Codex session, with no exit status from Codex itself.
    for (let i = 0; i < 2; i++) {
      const r = await cli(['wrap', '--agent', 'codex', '--', 'node', 'codenix-check.mjs'])
      expect(r.code).toBe(3)
    }
    const incident = await waitFor(async () => {
      const { body } = await call<{ incidents: { id: string; status: string }[] }>('GET', `/v1/tasks/${task.id}/incidents`)
      return body.incidents.find((i) => i.status === 'open')
    })
    expect(incident).toBeTruthy()
  }, 60_000)
})
