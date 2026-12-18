import { readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, basename } from 'node:path'
import { HostAgent, type EventV1, type HookEnvelope, type Task, type Workspace } from '@codenix/contracts'
import { OUTSIDE, toRelative } from '@codenix/core'
import { homePaths, type GapFile, type Store } from '@codenix/storage'
import { HttpError } from './errors'

export type IngestResult =
  | { accepted: true; seq: number | null; duplicate: boolean }
  | { accepted: false; reason: 'no_workspace' | 'needs_task' }

/** The detector is injected so ingest stays the only place events are written. */
export type EventProcessor = { process(task: Task, workspace: Workspace, event: EventV1): { incidentOpened: boolean } }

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
    private readonly onIncidentOpened?: (taskId: string) => void,
  ) {}

  hook(agent: HostAgent, envelope: HookEnvelope): IngestResult {
    this.drainGaps()
    return this.record(agent, envelope)
  }

  private record(agent: HostAgent, envelope: HookEnvelope): IngestResult {
    const cwd = real(envelope.cwd)
    const workspace = this.locate(cwd)
    if (!workspace) return { accepted: false, reason: 'no_workspace' }

    const result = this.store.tx((): (IngestResult & { taskId?: string; incidentOpened?: boolean }) => {
      let session = this.store.activeSession(workspace.id, agent, envelope.hostSessionId)
      if (!session) {
        const tasks = this.store.activeTasks(workspace.id)
        if (tasks.length !== 1) {
          // Never guess which task an agent belongs to. The developer binds it.
          this.store.notePending(workspace.id, agent, envelope.hostSessionId)
          return { accepted: false, reason: 'needs_task' }
        }
        const sawStart = envelope.observation.kind === 'start' || envelope.observation.kind === 'gap'
        session = this.attach(workspace.id, tasks[0]!.id, agent, envelope.hostSessionId, sawStart)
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
      if (event && this.detector) {
        // Same transaction as the event: a crash can never leave an event without its incident.
        const task = this.store.task(session.taskId)!
        incidentOpened = this.detector.process(task, workspace, event).incidentOpened
      }
      return { accepted: true, seq: event?.seq ?? null, duplicate: !event, taskId: session.taskId, incidentOpened }
    })
    const { taskId, incidentOpened, ...reply } = result
    if (taskId && !(reply.accepted && reply.duplicate)) {
      if (incidentOpened) {
        // The incident is already committed. A checkpoint failure must not turn this hook into an error.
        try {
          this.onIncidentOpened?.(taskId)
        } catch (error) {
          console.error('Checkpoint after incident failed:', error)
        }
      }
      this.changed(taskId)
    }
    return reply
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
      this.store.consumeHandoff(handoff.id, id)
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
