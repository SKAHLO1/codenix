import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import {
  CheckpointPayloadSchema,
  type CheckpointMeta,
  type CheckpointPayload,
  type CheckpointTrigger,
  type CheckpointView,
  type Drift,
  type DriftEntry,
  type FailedAttempt,
  type PathHash,
  type Task,
  type Workspace,
} from '@codenix/contracts'
import { canonicalJson, finalizeCheckpoint, renderCheckpointMarkdown, verifyCheckpoint } from '@codenix/core'
import type { Store } from '@codenix/storage'
import { HttpError } from './errors'
import { manifest } from './manifest'

const NAME = /^(\d+)-([0-9a-f-]{36})\.(json|md)$/

/** Write to a temp file, flush it, then rename over the target. A crash leaves only the temp file. */
function writeAtomic(file: string, text: string) {
  const tmp = `${file}.tmp`
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)
}

export function computeDrift(recorded: PathHash[], current: PathHash[], checkpointId: string, seq: number): Drift {
  const before = new Map(recorded.map((p) => [p.path, p.sha256]))
  const after = new Map(current.map((p) => [p.path, p.sha256]))
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort()
  const entries: DriftEntry[] = paths.map((path) => {
    const r = before.has(path) ? before.get(path)! : null
    const c = after.has(path) ? after.get(path)! : null
    const status = !before.has(path) ? 'added' : !after.has(path) ? 'deleted' : r === c ? 'unchanged' : 'modified'
    return { path, status, recorded: r, current: c }
  })
  return { checkpointId, seq, drift: entries.some((e) => e.status !== 'unchanged'), entries }
}

/**
 * F04 checkpoints. Built from stored facts only, deterministic, immutable, written to disk
 * atomically. SQLite holds the payload; the files are the same payload and Markdown.
 */
export class Checkpoints {
  constructor(
    private readonly store: Store,
    private readonly home: string,
    private readonly now: () => Date,
    private readonly newId: () => string,
  ) {}

  private root() {
    return join(this.home, 'checkpoints')
  }
  private dir(taskId: string) {
    return join(this.root(), taskId)
  }

  /**
   * Startup recovery. Temp files from a crash mid-write are removed; complete files whose DB
   * commit never happened are imported; DB rows whose file is missing are rewritten.
   */
  recover() {
    if (!existsSync(this.root())) return
    for (const taskId of readdirSync(this.root())) {
      const dir = this.dir(taskId)
      let names: string[]
      try {
        names = readdirSync(dir)
      } catch {
        continue
      }
      for (const name of names) if (name.endsWith('.tmp')) rmSync(join(dir, name), { force: true })
      if (!this.store.task(taskId)) continue
      for (const name of names.filter((n) => n.endsWith('.json') && !n.endsWith('.tmp')).sort()) {
        const match = NAME.exec(name)
        if (!match) continue
        try {
          const payload = CheckpointPayloadSchema.parse(JSON.parse(readFileSync(join(dir, name), 'utf8')))
          if (!verifyCheckpoint(payload) || payload.taskId !== taskId || payload.seq !== Number(match[1])) continue
          const id = match[2]!
          if (this.store.hasCheckpoint(id)) continue
          const previous = this.store.checkpoints(taskId).find((c) => c.seq === payload.seq - 1)
          this.store.insertCheckpoint(
            { id, taskId, seq: payload.seq, trigger: payload.trigger, digest: payload.digest, parentId: previous?.id ?? null, createdAt: payload.createdAt },
            payload,
          )
        } catch {
          // Not a complete checkpoint. Leave it alone; the last complete one still stands.
        }
      }
      for (const meta of this.store.checkpoints(taskId)) {
        const json = join(dir, `${meta.seq}-${meta.id}.json`)
        if (existsSync(json)) continue
        const row = this.store.checkpointRow(meta.id)
        if (!row) continue
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        writeAtomic(json, canonicalJson(row.payload))
        writeAtomic(join(dir, `${meta.seq}-${meta.id}.md`), renderCheckpointMarkdown(row.payload))
      }
    }
  }

  create(taskId: string, trigger: CheckpointTrigger): CheckpointView {
    const task = this.store.task(taskId)
    if (!task) throw new HttpError(404, 'not_found', 'That task was not found.')
    if (task.replay) throw new HttpError(422, 'replay_unsupported', 'Checkpoints are not available for the sample replay.')
    const workspace = this.store.workspace(task.workspaceId)
    if (!workspace) throw new HttpError(404, 'not_found', 'That workspace was not found.')

    // Synchronous end to end: two concurrent triggers cannot interleave or share a sequence number.
    const seq = this.store.maxCheckpointSeq(taskId) + 1
    const latest = this.store.latestCheckpoint(taskId)
    const id = this.newId()
    const createdAt = this.now().toISOString()
    const paths = manifest(workspace.root, task.scope)
    const facts = this.facts(task, paths)

    const payload = finalizeCheckpoint({
      repoId: workspace.repoId,
      baseSha: task.baseSha,
      taskId,
      seq,
      trigger,
      createdAt,
      objective: task.objective,
      criteria: task.criteria.map((c) => ({ ...c, status: 'pending' as const })),
      observed: facts.observed,
      proposed: facts.proposed,
    })
    const meta: CheckpointMeta = { id, taskId, seq, trigger, digest: payload.digest, parentId: latest?.meta.id ?? null, createdAt }

    const dir = this.dir(taskId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const json = join(dir, `${seq}-${id}.json`)
    const md = join(dir, `${seq}-${id}.md`)
    try {
      writeAtomic(json, canonicalJson(payload))
      writeAtomic(md, renderCheckpointMarkdown(payload))
    } catch (error) {
      rmSync(json + '.tmp', { force: true })
      rmSync(md + '.tmp', { force: true })
      throw error
    }
    this.store.insertCheckpoint(meta, payload)
    return { meta, payload, drift: computeDrift(paths, paths, id, seq) }
  }

  list(taskId: string): CheckpointMeta[] {
    return this.store.checkpoints(taskId)
  }

  view(id: string): CheckpointView {
    const row = this.store.checkpointRow(id)
    if (!row) throw new HttpError(404, 'not_found', 'That checkpoint was not found.')
    const task = this.store.task(row.meta.taskId)
    const workspace = task && this.store.workspace(task.workspaceId)
    const drift = task && workspace ? this.driftFor(task, workspace, row.payload, id) : computeDrift(row.payload.observed.paths, [], id, row.payload.seq)
    return { meta: row.meta, payload: row.payload, drift }
  }

  driftFor(task: Task, workspace: Workspace, payload: CheckpointPayload, checkpointId: string): Drift {
    const current = task.replay ? [] : manifest(workspace.root, task.scope)
    return computeDrift(payload.observed.paths, current, checkpointId, payload.seq)
  }

  export(id: string, format: 'md' | 'json'): string {
    const row = this.store.checkpointRow(id)
    if (!row) throw new HttpError(404, 'not_found', 'That checkpoint was not found.')
    return format === 'md' ? renderCheckpointMarkdown(row.payload) : canonicalJson(row.payload)
  }

  remove(taskId: string) {
    rmSync(this.dir(taskId), { recursive: true, force: true })
  }

  /** Everything here comes from stored facts. Nothing is invented. */
  private facts(task: Task, paths: PathHash[]) {
    const events = this.store.eventsBefore(task.id, Number.MAX_SAFE_INTEGER, 5000)
    const incidents = this.store.incidents(task.id)

    const lastTestEvent = events.findLast((e) => e.tests !== undefined)
    const lastTest = lastTestEvent?.tests
      ? { ...lastTestEvent.tests, eventId: lastTestEvent.id, at: lastTestEvent.receivedAt }
      : null

    const completed: { text: string; evidenceIds: string[] }[] = []
    if (lastTest && lastTest.failed === 0 && lastTest.total > 0) {
      completed.push({ text: `Last test run passed: ${lastTest.passed} of ${lastTest.total} tests.`, evidenceIds: [lastTest.eventId] })
    }
    const changes = new Map<string, string[]>()
    for (const e of events) {
      if (e.kind !== 'file.change') continue
      for (const path of e.paths) changes.set(path, [...(changes.get(path) ?? []), e.id])
    }
    for (const [path, ids] of [...changes].slice(0, 20)) {
      completed.push({ text: `Changed ${path} (${ids.length} ${ids.length === 1 ? 'edit' : 'edits'}).`, evidenceIds: ids.slice(-3) })
    }

    const decisions: { text: string; evidenceIds: string[] }[] = []
    for (const i of incidents) {
      if (i.status === 'dismissed') {
        decisions.push({
          text: i.muted ? `Muted repeated failures of "${i.operation}" for this session.` : `Dismissed repeated failures of "${i.operation}".`,
          evidenceIds: i.evidenceIds.slice(0, 3),
        })
      }
    }

    const failedAttempts: FailedAttempt[] = incidents.slice(0, 20).map((i) => ({
      incidentId: i.id,
      operation: i.operation,
      error: i.error,
      count: i.count,
      eventIds: i.evidenceIds,
    }))

    const openRisks: string[] = []
    const gaps = events.filter((e) => e.kind === 'gap').length
    if (gaps > 0) openRisks.push(`Activity missing: ${gaps} hook ${gaps === 1 ? 'event was' : 'events were'} not recorded.`)
    for (const i of incidents.filter((x) => x.status === 'open')) {
      openRisks.push(`Unresolved repeated failure of "${i.operation}": ${i.error} (${i.count}x).`)
    }
    for (const i of incidents.filter((x) => x.status === 'open' && x.confidence === 'low')) {
      openRisks.push(`The file digest for "${i.operation}" covered the whole workspace rather than a specific target.`)
    }
    if (!events.length) openRisks.push('No agent activity has been observed yet.')

    const open = incidents.find((i) => i.status === 'open')
    const pending = task.criteria[0]
    const proposed = {
      nextAction: open
        ? `Try a different approach for the repeated failure of "${open.operation}" before retrying it.`
        : gaps > 0
          ? 'Check that the agent hooks are delivering events before relying on this checkpoint.'
          : `Continue toward the objective: ${task.objective}`,
      nextCheck: pending ? `Confirm criterion ${pending.id}: ${pending.text}` : null,
    }

    return { observed: { decisions, completed, failedAttempts, paths, lastTest, openRisks }, proposed }
  }
}
