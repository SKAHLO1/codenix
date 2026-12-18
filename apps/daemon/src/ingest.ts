import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, basename } from 'node:path'
import { HostAgent, type EventV1, type HookEnvelope, type Task, type Workspace } from '@codenix/contracts'
import { OUTSIDE, excerpt, parseTestCounts, redact, stripAnsi, toRelative, touchesSensitiveFile } from '@codenix/core'
import { homePaths, type GapFile, type Store } from '@codenix/storage'
import { HttpError } from './errors'

export type IngestResult =
  | { accepted: true; seq: number | null; duplicate: boolean; response?: Record<string, unknown> }
  | { accepted: false; reason: 'no_workspace' | 'needs_task' }

/** The detector is injected so ingest stays the only place events are written. */
export type EventProcessor = { process(task: Task, workspace: Workspace, event: EventV1): { incidentOpened: boolean; incidentId?: string } }

/** Host-specific hook output (a Stop continuation) for the bridge to print. */
export type StopHook = (task: Task, sessionId: string, event: EventV1) => { response?: Record<string, unknown> } | undefined
/** Host-specific hook output for a SessionStart event (startup context carrying a handoff brief). */
export type StartHook = (agent: HostAgent, task: Task, sessionId: string, event: EventV1) => { response?: Record<string, unknown> } | undefined

export type IngestHooks = {
  /** Takes the incident checkpoint, synchronously after the event commits. */
  onIncidentOpened?: (taskId: string) => void
  /** Recovery controller: prepares a suggestion when a new incident opens. */
  onIncident?: (incidentId: string) => Promise<void> | void
  /** Runs inside the ingest transaction. May return a host-specific response for the bridge. */
  onStop?: StopHook
  /** Runs inside the ingest transaction for a SessionStart event. May return startup context for the bridge. */
  onStart?: StartHook
  /** Runs inside the ingest transaction for every other event. */
  onEvent?: (taskId: string, sessionId: string, event: EventV1) => void
}

const real = (path: string) => {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

export class Ingest {
  constructor(
    private readonly store: Store,
    private readonly home: string,
    private readonly changed: (taskId: string) => void,
    private readonly detector?: EventProcessor,
    private readonly hooks?: IngestHooks,
  ) {}

  hook(agent: HostAgent, envelope: HookEnvelope): IngestResult {
    this.drainGaps()
    return this.record(agent, envelope)
  }

  private record(agent: HostAgent, envelope: HookEnvelope): IngestResult {
    const cwd = real(envelope.cwd)
    const workspace = this.locate(cwd)
    if (!workspace) return { accepted: false, reason: 'no_workspace' }

    const result = this.store.tx((): (IngestResult & { taskId?: string; incidentOpened?: boolean; incidentId?: string }) => {
      let session = this.store.activeSession(workspace.id, agent, envelope.hostSessionId)
      if (!session) {
        const tasks = this.store.activeTasks(workspace.id)
        // A reviewed handoff names the task its target agent should resume; use it only when unambiguous.
        const candidates = tasks.length === 1 ? tasks : tasks.filter((t) => this.store.pendingHandoff(t.id, agent))
        if (candidates.length !== 1) {
          // Never guess which task an agent belongs to. The developer binds it.
          this.store.notePending(workspace.id, agent, envelope.hostSessionId)
          return { accepted: false, reason: 'needs_task' }
        }
        const sawStart = envelope.observation.kind === 'start' || envelope.observation.kind === 'gap'
        session = this.attach(workspace.id, candidates[0]!.id, agent, envelope.hostSessionId, sawStart)
      }
      const paths = envelope.observation.paths.map((p) => {
        const absolute = isAbsolute(p) ? p : join(cwd, p)
        return toRelative(workspace.root, join(real(dirname(absolute)), basename(absolute))) ?? OUTSIDE
      })
      const event = this.store.appendEvent(session.id, {
        sourceKey: envelope.sourceKey,
        weakKey: envelope.weakKey,
        observation: { ...envelope.observation, paths: [...new Set(paths)] },
      })
      let incidentOpened = false
      let incidentId: string | undefined
      let response: Record<string, unknown> | undefined
      if (event) {
        const task = this.store.task(session.taskId)!
        if (this.detector) {
          // Same transaction as the event: a crash can never leave an event without its incident.
          const detected = this.detector.process(task, workspace, event)
          incidentOpened = detected.incidentOpened
          incidentId = detected.incidentId
        }
        // Recovery delivery is claimed in the same transaction as the Stop event itself.
        if (event.kind === 'stop') response = this.hooks?.onStop?.(task, session.id, event)?.response
        else {
          // A handoff brief is delivered as startup context on the host's SessionStart event.
          if (event.kind === 'start') response = this.hooks?.onStart?.(agent, task, session.id, event)?.response
          this.hooks?.onEvent?.(task.id, session.id, event)
        }
      }
      return { accepted: true, seq: event?.seq ?? null, duplicate: !event, taskId: session.taskId, incidentOpened, incidentId, response }
    })
    const { taskId, incidentOpened, incidentId, ...reply } = result
    if (taskId && !(reply.accepted && reply.duplicate)) {
      if (incidentOpened) {
        // The incident is already committed. A checkpoint failure must not turn this hook into an error.
        try {
          this.hooks?.onIncidentOpened?.(taskId)
        } catch (error) {
          console.error('Checkpoint after incident failed:', error)
        }
        if (incidentId) {
          Promise.resolve(this.hooks?.onIncident?.(incidentId)).catch((error: Error) => console.error('Recovery after incident failed:', error))
        }
      }
      this.changed(taskId)
    }
    return reply
  }

  /**
   * The approved test wrapper: the developer (or an agent whose shell results carry no exit
   * status) runs a command through Codenix, which observes the real exit code locally and
   * records it against that agent's active session. The source is labeled in every event.
   */
  wrap(agent: HostAgent, cwd: string, command: string, exitCode: number | null, output: string): IngestResult {
    const workspace = this.locate(real(cwd))
    if (!workspace) return { accepted: false, reason: 'no_workspace' }
    const session = this.store.latestActiveSession(workspace.id, agent)
    if (!session) {
      throw new HttpError(409, 'no_session', `No active ${agent} session was found in this repository. Run the command from inside that agent's tool call.`)
    }
    const cleaned = excerpt(redact(stripAnsi(command), { home: homedir() }), 1000).text
    const text = stripAnsi(output).replace(/\r\n/g, '\n').trim()
    const out = touchesSensitiveFile(command)
      ? { text: '[output withheld: the command touches a credential file]', truncated: false, tests: undefined }
      : { ...excerpt(redact(text, { home: homedir() })), tests: parseTestCounts(text) }
    const failed = exitCode !== null && exitCode !== 0
    return this.record(agent, {
      v: 1,
      // Unique per wrapper run: a repeated command is a genuinely repeated attempt.
      sourceKey: `wrap:${randomUUID()}`,
      weakKey: false,
      hostSessionId: session.hostSessionId,
      cwd,
      observation: {
        kind: 'tool.end',
        tool: 'codenix-wrap',
        operation: cleaned,
        paths: [],
        ...(exitCode === null ? { outcome: 'unknown' as const } : { outcome: exitCode === 0 ? ('ok' as const) : ('failed' as const), exitCode }),
        ...(out.text ? { [failed ? 'errorExcerpt' : 'outputExcerpt']: out.text } : {}),
        ...(out.truncated ? { truncated: true } : {}),
        ...(out.tests ? { tests: out.tests } : {}),
        note: 'Exit status captured locally by the codenix test wrapper, not by the agent.',
      },
    })
  }

  bind(pendingId: string, taskId: string) {
    const pending = this.store.pendingById(pendingId)
    if (!pending) throw new HttpError(404, 'not_found', 'That session is no longer waiting for a task.')
    const task = this.store.task(taskId)
    if (!task || task.workspaceId !== pending.workspaceId) throw new HttpError(404, 'not_found', 'The task was not found in this workspace.')
    if (task.status !== 'active') throw new HttpError(409, 'task_closed', 'That task is closed. Choose an active task.')
    const session = this.store.tx(() => this.attach(task.workspaceId, task.id, pending.agent, pending.hostSessionId, false))
    this.changed(taskId)
    return { sessionId: session.id }
  }

  private attach(workspaceId: string, taskId: string, agent: HostAgent, hostSessionId: string, sawStart: boolean) {
    const skipped = this.store.takePending(workspaceId, agent, hostSessionId)
    const id = this.store.createSession(taskId, agent, hostSessionId)
    if (skipped > 0 || !sawStart) {
      const note = skipped > 0
        ? `${skipped} earlier hook ${skipped === 1 ? 'event was' : 'events were'} not recorded: no task was selected.`
        : 'Codenix attached mid-session. Earlier activity was not observed.'
      this.store.appendEvent(id, { sourceKey: 'attach', weakKey: false, observation: { kind: 'gap', paths: [], note } })
    }
    // A reviewed handoff is bound to the next session of its target agent, visibly in the stream.
    const handoff = this.store.pendingHandoff(taskId, agent)
    if (handoff) {
      this.store.appendEvent(id, {
        sourceKey: `handoff:${handoff.id}`,
        weakKey: false,
        observation: {
          kind: 'start',
          paths: [],
          note: `Resumed from handoff checkpoint #${handoff.seq}. Review the brief on the Handoff page before continuing. Automatic recovery stays off.`,
        },
      })
      // Bound here; consumed only when the host's SessionStart actually carries the brief.
      this.store.bindHandoff(handoff.id, id)
    }
    return { id, taskId }
  }

  private locate(cwd: string): Workspace | undefined {
    return this.store
      .workspaces()
      .filter((w) => isAbsolute(w.root) && toRelative(w.root, cwd) !== null)
      .sort((a, b) => b.root.length - a.root.length)[0]
  }

  /** Turns markers the bridge left while the daemon was unreachable into visible gap events. */
  drainGaps() {
    const dir = homePaths(this.home).gaps
    const groups = new Map<string, { gap: GapFile; agent: HostAgent; key: string; files: string[] }>()
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      const file = join(dir, name)
      try {
        const gap = JSON.parse(readFileSync(file, 'utf8')) as GapFile
        const agent = HostAgent.parse(gap.agent)
        const key = JSON.stringify([agent, gap.hostSessionId, gap.cwd, gap.reason])
        const group = groups.get(key) ?? { gap, agent, key: name, files: [] }
        group.files.push(file)
        groups.set(key, group)
      } catch {
        rmSync(file, { force: true })
      }
    }
    for (const { gap, agent, key, files } of groups.values()) {
      const n = files.length
      this.record(agent, {
        v: 1,
        sourceKey: `gap:${key}`,
        weakKey: true,
        hostSessionId: String(gap.hostSessionId).slice(0, 200),
        cwd: String(gap.cwd),
        observation: {
          kind: 'gap',
          paths: [],
          note: `${n} hook ${n === 1 ? 'event' : 'events'} not recorded: ${String(gap.reason).slice(0, 200)}`,
        },
      })
      for (const file of files) rmSync(file, { force: true })
    }
  }
}
