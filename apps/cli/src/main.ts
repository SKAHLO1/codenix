import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { adapters } from '@codenix/adapters'
import {
  HANDOFF_MAX_BYTES,
  HostAgent,
  type CheckpointView,
  type HandoffExport,
  type HandoffImport,
  type HandoffMeta,
  type HandoffValidation,
  type PendingSession,
  type RecoveryStatus,
  type Task,
  type TaskDetail,
  type VerificationReport,
  type Workspace,
} from '@codenix/contracts'
import { RUNNER_IMAGE, runnerStatus } from '@codenix/runner'
import { dataDir } from '@codenix/storage/home'
import { api, CliError, daemonInfo } from './client'
import { connect, disconnect } from './connect'
import { doctor } from './doctor'

const DEFAULT_PORT = 47321
const distDir = dirname(fileURLToPath(import.meta.url))
/** First location that exists: the published package layout, then the repository layout. */
const asset = (...paths: string[]) => paths.find((path) => existsSync(path))
const HELP = `Codenix watches a coding agent and shows where it gets stuck.

  codenix daemon [--port ${DEFAULT_PORT}]        Run the local service
  codenix open                       Print the dashboard address and a sign-in code
  codenix doctor                     Check tools and connections
  codenix init [--repo .]            Register a repository
  codenix start --objective "…" --criterion "…" [--criterion "…"]
                [--include path] [--base HEAD] [--yes]
  codenix status                     Show the active task and its sessions
  codenix bind <session> <task>      Attach a waiting agent session to a task
  codenix close [task]               Close a task
  codenix checkpoint [--task id]     Save a checkpoint of the task now
  codenix handoff --to <claude|codex> [--out ./handoff] [--task id]
                                     Export a handoff brief and JSON
  codenix handoff --from <file|dir> [--yes]    Review and import a handoff
  codenix resume --from <file|dir> [--yes]     Same as "handoff --from"
  codenix switch <claude|codex> [--task id] [--out ./handoff] [--yes]
                                     Hand the task to the other agent: export, bind and deliver the brief at its next session start
  codenix verify [--task id] [--json]          Run the same new test on baseline and candidate
  codenix runner [build|status]      Build or check the isolated Docker test runner image
  codenix recovery [on|off|status] [--include path] [--yes]
                                              Control automatic recovery for the active task
  codenix wrap [--agent codex] -- <command>    Run a command with its exit status observed
  codenix connect <claude|codex> [--apply]    Preview or install agent hooks
  codenix disconnect <claude|codex>  Remove only the Codenix hooks
  codenix replay                     Play a labeled sample, no agent needed

Add --json for machine-readable output. Use --repo to target another folder.
Exit codes: 0 ok, 1 failed, 2 inconclusive, 3 unavailable.`

async function main(argv: string[]): Promise<void> {
  const { values: flags, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: 'string', default: '.' },
      port: { type: 'string' },
      objective: { type: 'string' },
      criterion: { type: 'string', multiple: true, default: [] },
      include: { type: 'string', multiple: true, default: [] },
      base: { type: 'string', default: 'HEAD' },
      preview: { type: 'boolean', default: false },
      apply: { type: 'boolean', default: false },
      to: { type: 'string' },
      out: { type: 'string' },
      from: { type: 'string' },
      task: { type: 'string' },
      agent: { type: 'string' },
      yes: { type: 'boolean', short: 'y', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  const [command, ...args] = positionals
  const repo = resolve(flags.repo)
  const print = (data: unknown, text: string) => console.log(flags.json ? JSON.stringify(data, null, 2) : text)
  const register = () => api<Workspace>('POST', '/v1/workspaces', { path: repo })

  if (flags.help || !command) return console.log(HELP)

  switch (command) {
    case 'daemon': {
      const { startDaemon } = await import('@codenix/daemon')
      const port = Number(flags.port ?? DEFAULT_PORT)
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError('--port must be a number from 0 to 65535.')
      const webRoot = asset(join(distDir, 'web'), join(distDir, '../../web/dist'))
      const daemon = await startDaemon({ home: dataDir(), port, webRoot }).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EADDRINUSE') throw error
        const codenix = await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(1000) })
          .then((r) => r.json().then((body: { name?: string }) => body.name === 'codenix'), () => false)
        throw new CliError(
          codenix
            ? `Another Codenix daemon is already running at http://127.0.0.1:${port} (possibly for a different data directory). Stop it, or start this one with --port <other>.`
            : `Port ${port} is in use. Choose another with --port.`,
          3,
        )
      })
      console.log(`Codenix is running at ${daemon.url}\nRun "codenix open" in another terminal for a sign-in code. Press Ctrl+C to stop.`)
      const stop = () => void daemon.close().then(() => process.exit(0))
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      return
    }
    case 'open': {
      const { code, expiresAt } = await api<{ code: string; expiresAt: string }>('POST', '/v1/pairing')
      const url = `http://127.0.0.1:${daemonInfo()!.port}`
      return print({ url, code, expiresAt }, `Open ${url}\nSign-in code: ${code} (works once, for 5 minutes)`)
    }
    case 'doctor': {
      const checks = await doctor(repo)
      const width = Math.max(...checks.map((c) => c.name.length))
      return print({ checks }, checks.map((c) => `${c.state.padEnd(7)}  ${c.name.padEnd(width)}  ${c.detail}${c.state === 'ok' ? '' : `. Needed for ${c.neededFor}.`}`).join('\n'))
    }
    case 'init': {
      const workspace = await register()
      return print(workspace, `Registered ${workspace.name} (${workspace.root})`)
    }
    case 'start': {
      const { objective, criteria } = await ask(flags.objective, flags.criterion)
      const workspace = await register()
      const preview = await api<{ count: number; files: string[]; withheld: number }>('POST', `/v1/workspaces/${workspace.id}/preview`, { scope: flags.include })
      if (!flags.json) {
        console.log(`Included files: ${preview.count}${preview.withheld ? ` (${preview.withheld} credential files left out)` : ''}`)
        for (const file of preview.files.slice(0, 15)) console.log(`  ${file}`)
        if (preview.count > 15) console.log(`  …and ${preview.count - 15} more`)
      }
      if (!flags.yes && process.stdin.isTTY && !flags.json && !(await confirm('Start this task?'))) throw new CliError('Cancelled. No task was created.')
      const task = await api<Task>('POST', '/v1/tasks', { workspaceId: workspace.id, objective, criteria, base: flags.base, scope: flags.include })
      return print(task, `Started task ${task.id}\nBaseline ${task.baseSha.slice(0, 12)}${task.branch ? ` on ${task.branch}` : ''}`)
    }
    case 'status': {
      const { tasks } = await api<{ tasks: Task[] }>('GET', '/v1/tasks')
      const { workspaces } = await api<{ workspaces: (Workspace & { pending: PendingSession[] })[] }>('GET', '/v1/workspaces')
      const active = await Promise.all(tasks.filter((t) => t.status === 'active' && !t.replay).map((t) => api<TaskDetail>('GET', `/v1/tasks/${t.id}`)))
      const waiting = workspaces.flatMap((w) => w.pending)
      const handoffs = await Promise.all(active.map(async ({ task }) => {
        const { handoffs: list } = await api<{ handoffs: HandoffMeta[] }>('GET', `/v1/tasks/${encodeURIComponent(task.id)}/handoffs`)
        return list.filter((h) => h.status === 'reviewed' && !h.consumedAt).map((h) => `  handoff ready for ${h.to} (checkpoint #${h.checkpointSeq})`)
      }))
      const lines = active.flatMap(({ task, workspace, sessions }) => [
        `${task.objective}`,
        `  task ${task.id} in ${workspace.name}`,
        ...(sessions.length
          ? sessions.map((s) => `  ${s.agent}  ${s.stats.toolCalls} tool calls, ${s.stats.failed} failed, last seen ${new Date(s.lastSeen).toLocaleTimeString()}`)
          : ['  No agent has connected yet.']),
      ])
      lines.push(...handoffs.flat())
      if (waiting.length) lines.push('Waiting for a task:', ...waiting.map((p) => `  ${p.agent} session ${p.id} (${p.skipped} events not recorded)`))
      return print({ active, waiting }, lines.join('\n') || 'No active task. Create one with "codenix start".')
    }
    case 'bind': {
      const result = await api<{ sessionId: string }>('POST', '/v1/sessions/bind', { pendingId: args[0], taskId: args[1] })
      return print(result, 'Session attached.')
    }
    case 'close': {
      const id = args[0] ?? (await onlyActive(await register()))
      const task = await api<Task>('POST', `/v1/tasks/${encodeURIComponent(id)}/close`)
      return print(task, `Closed "${task.objective}"`)
    }
    case 'checkpoint': {
      const id = flags.task ?? (await onlyActive(await register()))
      const view = await api<CheckpointView>('POST', `/v1/tasks/${encodeURIComponent(id)}/checkpoints`, { trigger: 'manual' })
      return print(view, `Checkpoint #${view.meta.seq} saved (digest ${view.meta.digest.slice(0, 12)}).\n${view.meta.id}`)
    }
    case 'handoff': {
      if (flags.from) return importHandoff(flags.from, { repo, yes: flags.yes, json: flags.json, print })
      if (!flags.to) throw new CliError('Choose a target agent with --to claude or --to codex. To import, use --from <file or folder>.')
      const agent = HostAgent.safeParse(flags.to)
      if (!agent.success) throw new CliError('--to must be claude or codex.')
      const id = flags.task ?? (await onlyActive(await register()))
      const exported = await api<HandoffExport>('POST', `/v1/tasks/${encodeURIComponent(id)}/handoff`, { to: agent.data })
      const out = resolve(flags.out ?? './handoff')
      mkdirSync(out, { recursive: true })
      const json = join(out, 'handoff.json')
      const md = join(out, 'handoff.md')
      writeAtomic(json, JSON.stringify(exported.bundle, null, 2) + '\n')
      writeAtomic(md, exported.markdown)
      const drift = exported.bundle.drift
      const changed = drift.entries.filter((e) => e.status !== 'unchanged')
      const lines = [
        `Handoff for ${agent.data} written to ${out}`,
        `  handoff.json  version ${exported.bundle.v}, digest ${exported.bundle.digest.slice(0, 12)}`,
        '  handoff.md',
        `Checkpoint #${exported.bundle.checkpoint.seq} (${exported.bundle.checkpoint.digest.slice(0, 12)}).`,
        ...(drift.drift ? [`Files changed since that checkpoint: ${changed.map((e) => `${e.status} ${e.path}`).join(', ')}`] : []),
        'The next session of the target agent shows the brief after "codenix handoff --from".',
      ]
      return print(exported, lines.join('\n'))
    }
    case 'resume': {
      if (!flags.from) throw new CliError('Use --from <file or folder> to import a handoff.')
      return importHandoff(flags.from, { repo, yes: flags.yes, json: flags.json, print })
    }
    case 'switch': {
      const agent = HostAgent.safeParse(args[0])
      if (!agent.success) throw new CliError('Choose the agent to switch to: "codenix switch claude" or "codenix switch codex".')
      const id = flags.task ?? (await onlyActive(await register()))
      const exported = await api<HandoffExport>('POST', `/v1/tasks/${encodeURIComponent(id)}/handoff`, { to: agent.data })
      const out = resolve(flags.out ?? './handoff')
      mkdirSync(out, { recursive: true })
      writeAtomic(join(out, 'handoff.json'), JSON.stringify(exported.bundle, null, 2) + '\n')
      writeAtomic(join(out, 'handoff.md'), exported.markdown)
      const label = adapters[agent.data].label
      if (!flags.yes) {
        if (!process.stdin.isTTY || flags.json) throw new CliError(`Handoff files are in ${out}. Add --yes to bind them to the next ${label} session.`)
        if (!(await confirm(`Bind this handoff to the next ${label} session in this repository?`))) throw new CliError(`Cancelled. Files are in ${out}; the handoff was not bound.`)
      }
      const result = await api<HandoffImport>('POST', '/v1/handoff/import', { text: JSON.stringify(exported.bundle), repo, reviewed: true })
      const injected = adapters[agent.data].capabilities().startupContext
      const lines = [
        `Handoff written to ${out} (checkpoint #${exported.bundle.checkpoint.seq}, digest ${exported.bundle.digest.slice(0, 12)}).`,
        `Bound to the next ${label} session on task ${result.taskId} in ${result.mode} mode.`,
        ...(result.drift ? ['Files differ from the checkpoint: review them before continuing.'] : []),
        injected
          ? `Start ${label} in this repository. The brief is injected at session start and also shown on the Handoff page.`
          : `Start ${label} in this repository. The brief appears as a visible start event and on the Handoff page.`,
        'No model call was made for this handoff.',
      ]
      return print({ ...result, out, checkpointSeq: exported.bundle.checkpoint.seq, injected }, lines.join('\n'))
    }
    case 'verify': {
      const id = flags.task ?? (await onlyActive(await register()))
      let report = await api<VerificationReport>('POST', `/v1/tasks/${encodeURIComponent(id)}/verifications`, {})
      const deadline = Date.now() + 150_000
      while (report.state === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000))
        report = await api<VerificationReport>('GET', `/v1/verifications/${report.id}`)
      }
      if (report.state === 'running') throw new CliError('The verification is still running. Check the dashboard for its result.', 2)
      const lines = [
        `Verification ${report.id}`,
        `Verdict: ${report.verdict ?? report.state}${report.stale ? ' (stale: files changed after the run)' : ''}`,
        ...report.criteria.map((c) => `  ${c.status.padEnd(9)} ${c.id}: ${c.text}`),
        `Suite: baseline ${report.suite.baseline?.status ?? 'not run'}, candidate ${report.suite.candidate?.status ?? 'not run'}`,
        ...report.limitations.map((l) => `Note: ${l}`),
        report.nextAction,
        `Report: GET /v1/verifications/${report.id}/export?format=md`,
      ]
      return print(report, lines.join('\n'))
    }
    case 'runner': {
      const sub = args[0] ?? 'status'
      if (sub === 'status') {
        const status = await runnerStatus()
        if (!status.ok) throw new CliError(status.reason, 3, 'runner_unavailable')
        return print(status, `Runner image ${RUNNER_IMAGE} is ready (${status.imageId.slice(0, 12)}).`)
      }
      if (sub !== 'build') throw new CliError('Use "codenix runner build" or "codenix runner status".')
      const context = asset(join(distDir, '../runner-image'), join(distDir, '../../../packages/runner/image'))
      if (!context) throw new CliError('The runner image files are missing from this install. Reinstall codenix.', 3)
      console.log(`Building ${RUNNER_IMAGE} from ${context}. The pinned base image is downloaded once.`)
      const result = spawnSync('docker', ['build', '-t', RUNNER_IMAGE, context], { stdio: 'inherit', windowsHide: true })
      if (result.error) throw new CliError('Docker was not found. Install Docker and make sure "docker" is on PATH.', 3)
      if (result.status !== 0) throw new CliError(`Docker build failed with exit code ${result.status ?? 'unknown'}.`)
      return print({ image: RUNNER_IMAGE, context }, `Runner image ${RUNNER_IMAGE} is ready.`)
    }
    case 'recovery': {
      const sub = args[0] ?? 'status'
      const id = flags.task ?? (await onlyActive(await register()))
      if (sub === 'status') {
        const status = await api<RecoveryStatus>('GET', `/v1/tasks/${encodeURIComponent(id)}/recovery`)
        const lines = [
          `Mode: ${status.mode} (policy v${status.policyVersion})`,
          `Interventions used: ${status.usedThisTask} of ${status.limits.maxPerTask}`,
          `Provider: ${status.provider.label}`,
          ...status.interventions.map((i) => `  ${i.state.padEnd(12)} ${i.note ?? ''}`.trimEnd()),
        ]
        return print(status, lines.join('\n'))
      }
      if (sub === 'off') {
        const status = await api<RecoveryStatus>('POST', `/v1/tasks/${encodeURIComponent(id)}/recovery/cancel`)
        return print(status, 'Recovery cancelled and set to assisted. The host agent may still be running.')
      }
      if (sub === 'on') {
        if (!flags.include.length) throw new CliError('Name the reviewed file scope with --include, for example --include src.')
        if (!flags.yes && process.stdin.isTTY && !flags.json) {
          console.log(`Automatic recovery can send one corrective instruction per incident (at most ${'2'} per task, 120 seconds each) to the next Claude Code Stop event.`)
          console.log(`Files in scope: ${flags.include.join(', ')}`)
          console.log('Suggestions come from the configured provider; nothing runs outside the isolated runner.')
          if (!(await confirm('Enable automatic recovery?'))) throw new CliError('Cancelled. Recovery stays assisted.')
        }
        const status = await api<RecoveryStatus>('POST', `/v1/tasks/${encodeURIComponent(id)}/recovery`, { mode: 'automatic', confirmedScope: flags.include })
        return print(status, `Automatic recovery is on (policy v${status.policyVersion}). Stop it any time with "codenix recovery off".`)
      }
      throw new CliError('Use "codenix recovery on", "off" or "status".')
    }
    case 'wrap': {
      if (!args.length) throw new CliError('Name the command after --, for example: codenix wrap -- pnpm vitest run')
      // Args are quoted only when they contain whitespace; anything more exotic belongs in a script file.
      const command = args.map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '')}"` : a)).join(' ')
      const agent = HostAgent.safeParse(flags.agent ?? 'codex')
      if (!agent.success) throw new CliError('--agent must be claude or codex.')
      const result = spawnSync(command, { shell: true, windowsHide: true, maxBuffer: 1024 * 1024, timeout: 300_000, cwd: repo })
      const output = `${result.stdout?.toString() ?? ''}${result.stderr ? '\n' + result.stderr.toString() : ''}`.trim().slice(0, 64 * 1024)
      const exit = result.status
      try {
        await api('POST', '/v1/wrap', {
          agent: agent.data,
          cwd: repo,
          command,
          exitCode: exit,
          output,
        })
      } catch (error) {
        // Never let observation break the agent's own command.
        console.error(`codenix: ${(error as Error).message}`)
      }
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
      process.exitCode = exit ?? 1
      return
    }
    case 'connect': {
      if (flags.preview && flags.apply) throw new CliError('Choose either --preview or --apply.')
      const r = connect(args[0], repo, flags.apply)
      const lines = [r.changed ? `${r.applied ? 'Updated' : 'Would change'} ${r.file}\n\n${r.diff}\n` : `Already connected: ${r.file}`]
      if (r.backup) lines.push(`Backup: ${r.backup}`)
      if (r.commitWarning) lines.push('This file is not ignored by Git. It contains paths from this machine, so avoid committing it.')
      if (r.unverified) lines.push('This adapter was written from documentation and has not been confirmed against a real CLI.')
      lines.push(r.applied || !r.changed ? r.note : 'Nothing was written. Add --apply to install.')
      return print(r, lines.join('\n'))
    }
    case 'disconnect': {
      const r = disconnect(args[0], repo)
      return print(r, r.removed ? `Removed the Codenix hooks from ${r.file}\nBackup: ${r.backup}` : 'No Codenix hooks were installed here.')
    }
    case 'replay': {
      const { taskId } = await api<{ taskId: string }>('POST', '/v1/replays', {})
      return print({ taskId }, 'Playing the sample. Open the dashboard to watch it.')
    }
    default:
      throw new CliError(`Unknown command "${command}". Run "codenix --help".`)
  }
}

function writeAtomic(file: string, text: string) {
  const tmp = `${file}.codenix-tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

/** Reviews an untrusted handoff, shows drift, and only imports after an explicit yes. */
async function importHandoff(
  source: string,
  { repo, yes, json, print }: { repo: string; yes: boolean; json: boolean; print: (data: unknown, text: string) => void },
): Promise<void> {
  const path = resolve(source)
  if (!existsSync(path)) throw new CliError(`No handoff found at ${path}.`)
  const file = statSync(path).isDirectory() ? join(path, 'handoff.json') : path
  if (!existsSync(file)) throw new CliError(`No handoff.json found in ${path}.`)
  if (statSync(file).size > HANDOFF_MAX_BYTES) throw new CliError(`The handoff file is larger than ${Math.round(HANDOFF_MAX_BYTES / 1024)} KB.`)
  const text = readFileSync(file, 'utf8')
  const preview = await api<HandoffValidation>('POST', '/v1/handoff/preview', { text, repo })
  if (!preview.ok) throw new CliError(`${preview.message} (${preview.code})`, 1, preview.code)

  if (!json) {
    const changed = preview.drift.entries.filter((e) => e.status !== 'unchanged')
    console.log(`Handoff to ${preview.to} — ${preview.objective}`)
    console.log(`Checkpoint #${preview.checkpointSeq} (${preview.checkpointDigest.slice(0, 12)})${preview.existingTask ? ', continuing an existing task here' : ', new task here'}`)
    console.log('Remaining criteria:')
    for (const c of preview.remainingCriteria) console.log(`  ${c.id}: ${c.text}`)
    if (preview.failedAttempts.length) {
      console.log('Prior failed attempts:')
      for (const f of preview.failedAttempts) console.log(`  ${f.operation} — ${f.error} (${f.count}x)`)
    }
    console.log(preview.drift.drift ? `Files differ from the checkpoint (${changed.length}):` : 'No file differences from the checkpoint.')
    for (const e of changed.slice(0, 50)) console.log(`  ${e.status}: ${e.path}`)
    if (changed.length > 50) console.log(`  …and ${changed.length - 50} more`)
    console.log('The imported task starts in assisted mode. Automatic recovery is never inherited.')
    console.log('The brief is shown to the next session of the target agent after import.\n')
  }
  if (!yes) {
    if (!process.stdin.isTTY || json) throw new CliError('Add --yes to import this handoff.')
    if (!(await confirm(`Import this handoff for ${preview.to}?`))) throw new CliError('Cancelled. Nothing was imported.')
  }
  const result = await api<HandoffImport>('POST', '/v1/handoff/import', { text, repo, reviewed: true })
  const lines = [
    `Imported handoff for ${result.to} (task ${result.taskId}) in ${result.mode} mode.`,
    ...(result.drift ? ['Files differ from the checkpoint: review them before continuing.'] : []),
    `The brief is bound to the next ${result.to} session on this task.`,
  ]
  return print(result, lines.join('\n'))
}

async function onlyActive(workspace: Workspace): Promise<string> {
  const { tasks } = await api<{ tasks: Task[] }>('GET', '/v1/tasks')
  const active = tasks.filter((t) => t.status === 'active' && t.workspaceId === workspace.id)
  if (active.length !== 1) throw new CliError(active.length ? 'Several tasks are active. Name the one to close.' : 'No task is active in this repository.')
  return active[0]!.id
}

async function ask(objective: string | undefined, criteria: string[]) {
  if (objective && criteria.length) return { objective, criteria }
  if (!process.stdin.isTTY) throw new CliError('Provide --objective and at least one --criterion.')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const goal = objective ?? (await rl.question('What should the agent achieve? '))
    const list = [...criteria]
    while (true) {
      const next = (await rl.question(`Success criterion ${list.length + 1}${list.length ? ' (Enter to finish)' : ''}: `)).trim()
      if (next) list.push(next)
      else if (list.length) return { objective: goal, criteria: list }
    }
  } finally {
    rl.close()
  }
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} (y/n) `)).trim())
  } finally {
    rl.close()
  }
}

main(process.argv.slice(2)).catch((error: Error) => {
  const known = error instanceof CliError
  const usage = (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')
  if (process.argv.includes('--json')) console.log(JSON.stringify({ error: { code: known ? error.code : 'failed', message: error.message } }))
  else console.error(known || usage ? error.message : (error.stack ?? error.message))
  process.exitCode = known ? error.exitCode : 1
})
