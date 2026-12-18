import { homedir } from 'node:os'
import { adapters } from '@codenix/adapters'
import type {
  CheckpointMeta,
  CheckpointPayload,
  Criterion,
  Drift,
  EventV1,
  HandoffBundle,
  HandoffExport,
  HandoffFrom,
  HandoffImport,
  HandoffPreview,
  HandoffValidation,
  HostAgent,
  Task,
  Workspace,
} from '@codenix/contracts'
import { finalizeHandoff, parseHandoff, redact, verifyCheckpoint } from '@codenix/core'
import type { Store } from '@codenix/storage'
import type { Checkpoints } from './checkpoints'
import { HttpError } from './errors'
import { hasCommit, inspectRepo, resolveBase } from './git'
import { manifest } from './manifest'

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/** Imported text is untrusted: plain text only, no control characters, secrets and home paths masked. */
export const sanitizeUntrusted = (text: string, home = homedir()) => redact(text.replace(CONTROL, ''), { home })

export class HandoffService {
  constructor(
    private readonly store: Store,
    private readonly now: () => Date,
    private readonly newId: () => string,
    private readonly checkpoints: Checkpoints,
  ) {}

  preview(taskId: string, to: HostAgent): HandoffPreview {
    const { task, workspace } = this.locate(taskId)
    const latest = this.store.latestCheckpoint(taskId)
    if (!latest) throw new HttpError(409, 'no_checkpoint', 'No checkpoint exists for this task yet. Save one first.')
    const drift = this.checkpoints.driftFor(task, workspace, latest.payload, latest.meta.id)
    const bundle = finalizeHandoff(this.input(task, workspace, to, latest.meta, latest.payload, drift))
    return {
      to,
      checkpointSeq: latest.meta.seq,
      checkpointDigest: latest.meta.digest,
      remainingCriteria: bundle.remainingCriteria,
      failedAttempts: bundle.failedAttempts,
      drift,
      markdown: bundle.brief,
    }
  }

  /** Takes a fresh handoff checkpoint, then builds the bundle from it and records the export. */
  exportBundle(taskId: string, to: HostAgent): HandoffExport {
    const view = this.checkpoints.create(taskId, 'handoff')
    const { task, workspace } = this.locate(taskId)
    const drift = this.checkpoints.driftFor(task, workspace, view.payload, view.meta.id)
    const bundle = finalizeHandoff(this.input(task, workspace, to, view.meta, view.payload, drift))
    this.store.insertHandoff({
      id: this.newId(),
      taskId,
      to,
      checkpointSeq: view.meta.seq,
      checkpointDigest: view.meta.digest,
      bundleDigest: bundle.digest,
      status: 'exported',
      drift: drift.drift,
      brief: bundle.brief,
      createdAt: this.now().toISOString(),
      consumedAt: null,
    })
    return { bundle, markdown: bundle.brief }
  }

  /**
   * Startup context for the session a brief was bound to. The first SessionStart consumes the
   * handoff (marking delivery only when the host actually gets a shaped response); a later
   * compact or clear start of the same session redelivers it. No model call is involved.
   */
  startupContext(agent: HostAgent, taskId: string, sessionId: string, event: EventV1): { response?: Record<string, unknown> } | undefined {
    const bound = this.store.boundHandoffForSession(sessionId)
    if (!bound || bound.taskId !== taskId || bound.to !== agent) return undefined
    const first = bound.status !== 'consumed'
    const reset = /^(compact|clear)\b/i.test(event.note ?? '')
    if (!first && !reset) return undefined
    const response = adapters[agent].startupResponse?.(bound.brief)
    if (first) this.store.consumeHandoff(bound.id, sessionId)
    if (response) this.store.markHandoffDelivered(bound.id)
    return response ? { response } : undefined
  }

  private locate(taskId: string) {
    const task = this.store.task(taskId)
    if (!task) throw new HttpError(404, 'not_found', 'That task was not found.')
    if (task.replay) throw new HttpError(422, 'replay_unsupported', 'Handoff is not available for the sample replay.')
    const workspace = this.store.workspace(task.workspaceId)
    if (!workspace) throw new HttpError(404, 'not_found', 'That workspace was not found.')
    return { task, workspace }
  }

  private input(
    task: Task,
    workspace: Workspace,
    to: HostAgent,
    meta: CheckpointMeta,
    payload: CheckpointPayload,
    drift: Drift,
  ): Omit<HandoffBundle, 'v' | 'kind' | 'brief' | 'digest'> {
    const home = homedir()
    // The originating session is the current writer; archived sessions are previous writers.
    const all = this.store.sessions(task.id).filter((s) => s.agent !== 'replay')
    const active = all.filter((s) => !s.archived)
    const origin = (active.length ? active : all).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))[0]
    if (!origin) throw new HttpError(409, 'no_session', 'No agent session has worked on this task yet, so there is nothing to hand off.')
    const from: HandoffFrom = { agent: origin.agent, sessionId: origin.id, hostSessionId: origin.hostSessionId }
    const clean = (text: string) => redact(text, { home })
    const criteria: Criterion[] = task.criteria.map((c) => ({ id: c.id, text: clean(c.text) }))
    return {
      createdAt: this.now().toISOString(),
      to,
      from,
      task: {
        id: task.id,
        objective: clean(task.objective),
        criteria,
        baseSha: task.baseSha,
        branch: task.branch,
        scope: task.scope,
        mode: 'assisted',
      },
      repo: { repoId: workspace.repoId, baseSha: task.baseSha },
      // The payload is kept byte-for-byte: its digest must still verify after import.
      checkpoint: { seq: meta.seq, digest: meta.digest, createdAt: meta.createdAt, payload },
      remainingCriteria: payload.criteria.filter((c) => c.status !== 'verified').map((c) => ({ id: c.id, text: clean(c.text) })),
      failedAttempts: payload.observed.failedAttempts.map((f) => ({ ...f, operation: clean(f.operation), error: clean(f.error) })),
      drift: { drift: drift.drift, entries: drift.entries },
    }
  }

  /**
   * Validates an untrusted handoff text without changing anything: size, schema, digest,
   * checkpoint digest, repository and baseline. Drift is compared with this checkout.
   */
  async validate(text: string, repoPath: string): Promise<HandoffValidation> {
    const parsed = parseHandoff(text)
    if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message }
    const bundle = parsed.bundle
    if (!verifyCheckpoint(bundle.checkpoint.payload) || bundle.checkpoint.payload.digest !== bundle.checkpoint.digest) {
      return { ok: false, code: 'bad_digest', message: 'The checkpoint inside the handoff does not match its digest.' }
    }
    if (bundle.repo.baseSha !== bundle.task.baseSha || bundle.checkpoint.payload.baseSha !== bundle.task.baseSha) {
      return { ok: false, code: 'bad_schema', message: 'The handoff names inconsistent baselines.' }
    }
    let info: { root: string; repoId: string }
    try {
      info = await inspectRepo(repoPath)
    } catch (error) {
      if (error instanceof HttpError) return { ok: false, code: 'wrong_repository', message: 'That folder is not inside a local Git repository.' }
      throw error
    }
    if (bundle.repo.repoId !== info.repoId) {
      return { ok: false, code: 'wrong_repository', message: 'This handoff was exported from a different repository.' }
    }
    if (!hasCommit(info.root, bundle.repo.baseSha)) {
      return { ok: false, code: 'unknown_baseline', message: `The baseline commit ${bundle.repo.baseSha.slice(0, 12)} does not exist in this repository.` }
    }

    const current = manifest(info.root, bundle.task.scope)
    const recorded = bundle.checkpoint.payload.observed.paths
    const drift = driftOf(recorded, current, bundle.checkpoint.seq)
    const existing = this.store.workspaces().find((w) => w.root === info.root)
    const task = existing ? this.store.task(bundle.task.id) : undefined
    const clean = (t: string) => sanitizeUntrusted(t)
    return {
      ok: true,
      to: bundle.to,
      objective: clean(bundle.task.objective),
      remainingCriteria: bundle.remainingCriteria.map((c) => ({ id: c.id, text: clean(c.text) })),
      failedAttempts: bundle.failedAttempts.map((f) => ({ ...f, operation: clean(f.operation), error: clean(f.error) })),
      drift,
      checkpointSeq: bundle.checkpoint.seq,
      checkpointDigest: bundle.checkpoint.digest,
      existingTask: task && existing && task.workspaceId === existing.id ? task.id : null,
      markdown: clean(bundle.brief),
    }
  }

  /**
   * Imports a reviewed handoff into the current checkout. The imported task is always in
   * assisted mode, the previous writer sessions are archived, and the brief waits for the
   * next session of the target agent.
   */
  async import(text: string, repoPath: string): Promise<HandoffImport> {
    const checked = await this.validate(text, repoPath)
    if (!checked.ok) throw new HttpError(422, checked.code, checked.message)
    const parsed = parseHandoff(text)
    if (!parsed.ok) throw new HttpError(422, parsed.code, parsed.message)
    const bundle = parsed.bundle
    const info = await inspectRepo(repoPath)
    const workspace = this.store.upsertWorkspace(info)
    const { branch } = await resolveBase(info.root, 'HEAD')

    let task = this.store.task(bundle.task.id)
    if (task && task.workspaceId !== workspace.id) task = undefined
    if (task) {
      if (task.baseSha !== bundle.task.baseSha) {
        throw new HttpError(409, 'baseline_mismatch', 'This task exists here with a different baseline commit.')
      }
      this.store.reopenTask(task.id)
    } else {
      task = this.store.createTask({
        workspaceId: workspace.id,
        objective: sanitizeUntrusted(bundle.task.objective),
        criteria: bundle.task.criteria.map((c) => sanitizeUntrusted(c.text)),
        baseSha: bundle.task.baseSha,
        branch,
        scope: bundle.task.scope,
        // Never inherit automatic mode from an export. The schema also refuses it.
        mode: 'assisted',
        replay: false,
      })
    }

    const result = this.store.tx(() => {
      // Archive the old writer lease first, then record the reviewed brief for the next session.
      this.store.archiveSessions(task.id)
      const handoffId = this.newId()
      this.store.insertHandoff({
        id: handoffId,
        taskId: task.id,
        to: bundle.to,
        checkpointSeq: bundle.checkpoint.seq,
        checkpointDigest: bundle.checkpoint.digest,
        bundleDigest: bundle.digest,
        status: 'reviewed',
        drift: checked.drift.drift,
        brief: sanitizeUntrusted(bundle.brief),
        createdAt: this.now().toISOString(),
        consumedAt: null,
      })
      return handoffId
    })
    return { taskId: task.id, handoffId: result, mode: 'assisted', drift: checked.drift.drift, to: bundle.to }
  }
}

function driftOf(recorded: { path: string; sha256: string | null }[], current: { path: string; sha256: string | null }[], seq: number): Drift {
  const before = new Map(recorded.map((p) => [p.path, p.sha256]))
  const after = new Map(current.map((p) => [p.path, p.sha256]))
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort()
  const entries = paths.map((path) => {
    const r = before.has(path) ? before.get(path)! : null
    const c = after.has(path) ? after.get(path)! : null
    const status = !before.has(path) ? ('added' as const) : !after.has(path) ? ('deleted' as const) : r === c ? ('unchanged' as const) : ('modified' as const)
    return { path, status, recorded: r, current: c }
  })
  return { checkpointId: '', seq, drift: entries.some((e) => e.status !== 'unchanged'), entries }
}
