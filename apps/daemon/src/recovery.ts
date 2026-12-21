import { randomUUID } from 'node:crypto'
import type { EventV1, Incident, Intervention, RecoveryStatus, SuggestionRecord, Task, VerificationReport } from '@codenix/contracts'
import { RECOVERY_LIMITS } from '@codenix/contracts'
import type { Store } from '@codenix/storage'
import { HttpError } from './errors'
import { hashFile, manifest, manifestDigest } from './manifest'
import type { Suggestions } from './suggest'

/** The Claude Code Stop payload sets this after a hook already continued the turn once. */
export const STOP_HOOK_ACTIVE = 'stop_hook_active'
const ACTIVE: Intervention['state'][] = ['checkpointed', 'suggesting', 'ready', 'issued', 'observing', 'verifying']

/**
 * F08 recovery controller. Assisted by default: automatic mode is enabled per task after a
 * scope review, and every delivery is claimed transactionally so a duplicate callback, a
 * bridge crash or a restart can never issue the same instruction twice.
 */
export class Recovery {
  constructor(
    private readonly store: Store,
    private readonly now: () => Date,
    private readonly newId: () => string = randomUUID,
    private readonly suggestions: Suggestions,
    private readonly verify: { start(taskId: string, input: { interventionId?: string }): Promise<VerificationReport> },
    private readonly changed: (taskId: string) => void = () => {},
    private readonly provider: { name: 'fixture' | 'fireworks' | 'none'; label: string; live: boolean },
    /** Takes the "pre-intervention" checkpoint before any instruction is prepared. */
    private readonly beforeIntervention: (taskId: string) => void = () => {},
  ) {}

  status(taskId: string): RecoveryStatus {
    const task = this.store.task(taskId)
    if (!task) throw new HttpError(404, 'not_found', 'That task was not found.')
    this.tick(taskId)
    return {
      mode: task.mode,
      policyVersion: task.policyVersion,
      limits: RECOVERY_LIMITS,
      usedThisTask: this.store.countIssuedInterventions(taskId),
      active: this.store.activeIntervention(taskId) ?? null,
      interventions: this.store.interventions(taskId),
      provider: { name: this.provider.name, label: this.provider.label, live: this.provider.live },
    }
  }

  /** Enabling automatic mode requires an explicitly reviewed scope; disabling is always allowed. */
  setMode(taskId: string, mode: 'assisted' | 'automatic', confirmedScope: string[]): RecoveryStatus {
    const task = this.store.task(taskId)
    if (!task) throw new HttpError(404, 'not_found', 'That task was not found.')
    if (task.replay) throw new HttpError(422, 'replay_unsupported', 'Recovery is not available for the sample replay.')
    if (mode === 'automatic') {
      if (!confirmedScope.length) throw new HttpError(422, 'scope_required', 'Confirm the file scope before enabling automatic recovery.')
      for (const entry of confirmedScope) {
        if (/^[:/\\]|^[a-z]:|(^|[\\/])\.\.([\\/]|$)/i.test(entry)) {
          throw new HttpError(422, 'bad_scope', `"${entry}" must be a path or pattern inside the repository.`)
        }
      }
      if (this.store.countIssuedInterventions(taskId) >= RECOVERY_LIMITS.maxPerTask) {
        throw new HttpError(429, 'budget_exhausted', 'This task already used its intervention limit.')
      }
    }
    this.store.setRecoveryMode(taskId, mode)
    this.changed(taskId)
    return this.status(taskId)
  }

  /** Automatic mode: called when a new incident opens. No-op when the policy or budget says no. */
  async onIncident(incidentId: string): Promise<void> {
    const incident = this.store.incident(incidentId)
    if (!incident) return
    const task = this.store.task(incident.taskId)
    if (!task || task.mode !== 'automatic' || task.replay) return
    if (this.store.countIncidentInterventions(incident.id) >= RECOVERY_LIMITS.maxPerIncident) return
    if (this.store.countIssuedInterventions(task.id) >= RECOVERY_LIMITS.maxPerTask) return
    if (this.store.activeIntervention(task.id)) return // one active intervention per workspace
    await this.prepare(incident, null)
  }

  /** Assisted mode: the developer reviewed the suggestion and asked for it to be sent. */
  async send(incidentId: string): Promise<Intervention> {
    const incident = this.store.incident(incidentId)
    if (!incident) throw new HttpError(404, 'not_found', 'That incident was not found.')
    const session = this.store.sessions(incident.taskId).find((s) => s.id === incident.sessionId)
    if (session && session.agent === 'codex') {
      throw new HttpError(503, 'unsupported', 'Sending to Codex is not supported yet: its Stop continuation has not been verified against the real CLI.')
    }
    if (this.store.countIncidentInterventions(incident.id) >= RECOVERY_LIMITS.maxPerIncident) {
      throw new HttpError(409, 'already_sent', 'This incident already has an intervention.')
    }
    const task = this.store.task(incident.taskId)!
    if (this.store.countIssuedInterventions(task.id) >= RECOVERY_LIMITS.maxPerTask) {
      throw new HttpError(429, 'budget_exhausted', 'This task already used its intervention limit.')
    }
    if (this.store.activeIntervention(task.id)) {
      throw new HttpError(409, 'one_at_a_time', 'Another intervention is already active in this workspace.')
    }
    return this.prepare(incident, 'Queued by the developer (assisted mode).')
  }

  private async prepare(incident: Incident, note: string | null): Promise<Intervention> {
    const task = this.store.task(incident.taskId)!
    // F04: a checkpoint is taken before any intervention is prepared.
    try {
      this.beforeIntervention(task.id)
    } catch (error) {
      console.error('Pre-intervention checkpoint failed:', error)
    }
    const intervention: Intervention = {
      id: this.newId(),
      taskId: task.id,
      incidentId: incident.id,
      sessionId: incident.sessionId,
      suggestionId: null,
      state: 'checkpointed',
      policyVersion: task.policyVersion,
      idempotencyKey: `${incident.id}:1`,
      createdAt: this.now().toISOString(),
      updatedAt: this.now().toISOString(),
      expiresAt: null,
      deliveredAt: null,
      verificationId: null,
      note,
    }
    this.store.insertIntervention(intervention)
    await this.requestSuggestion(intervention)
    return this.store.intervention(intervention.id)!
  }

  private async requestSuggestion(intervention: Intervention) {
    if (!this.store.transitionIntervention(intervention.id, 'checkpointed', 'suggesting')) return
    const incident = this.store.incident(intervention.incidentId)
    if (!incident || incident.status !== 'open') return this.expire(intervention.id, 'The incident closed before a suggestion was ready.')
    try {
      const suggestion = await this.suggestions.request(incident)
      const current = this.store.intervention(intervention.id)
      const task = this.store.task(intervention.taskId)
      if (!current || !ACTIVE.includes(current.state)) return // cancelled while we were asking
      if (!task || task.policyVersion !== intervention.policyVersion) {
        return this.expire(intervention.id, 'The recovery policy changed while the suggestion was being prepared.')
      }
      if (this.store.countIncidentInterventions(incident.id) > 1) return this.cancelRow(intervention.id)
      this.store.updateIntervention({ ...current, suggestionId: suggestion.id, state: 'ready', updatedAt: this.now().toISOString() })
      this.changed(intervention.taskId)
    } catch (error) {
      // Provider outage, invalid response or exhausted budget: manual recovery, never a resend.
      this.expire(intervention.id, error instanceof HttpError ? error.message : 'No suggestion could be prepared. Manual recovery is still available.')
    }
  }

  /**
   * Stop-event delivery. Called inside the ingest transaction, so the claim and the event
   * commit together. Returns the host-specific response for the bridge to print.
   */
  onStop(task: Task, sessionId: string, event: Pick<EventV1, 'note'>): { response: Record<string, unknown> } | undefined {
    this.tick(task.id)

    // A second Stop in the same prompt: judge the turn we already instructed.
    const inFlight = this.store
      .interventions(task.id)
      .find((i) => i.sessionId === sessionId && (i.state === 'issued' || i.state === 'observing'))
    if (inFlight) {
      if (inFlight.policyVersion !== task.policyVersion) return void this.expire(inFlight.id, 'The recovery policy changed after delivery.')
      if (inFlight.state === 'observing') {
        // Relevant edits happened; verify them on an immutable snapshot.
        if (this.store.transitionIntervention(inFlight.id, 'observing', 'verifying')) {
          void this.verify
            .start(task.id, { interventionId: inFlight.id })
            .catch(() => this.review(inFlight.id, 'The verification could not be started.'))
        }
        return
      }
      // Issued but nothing changed: stop here and ask for a review.
      return void this.review(inFlight.id, 'The agent stopped again without changing any files.')
    }

    const ready = this.store.readyInterventionForSession(sessionId)
    if (!ready) return
    if (ready.policyVersion !== task.policyVersion) return void this.expire(ready.id, 'The recovery policy changed before delivery.')
    const incident = this.store.incident(ready.incidentId)
    if (!incident || incident.status !== 'open') return void this.review(ready.id, 'The incident closed before delivery.')
    // Never continue a stop that the host already continued once.
    if (event.note?.startsWith(STOP_HOOK_ACTIVE)) return
    // The file digest must still match the incident: changed scope needs a human review first.
    if (this.currentDigest(task, incident) !== incident.digest) {
      return void this.review(ready.id, 'Files changed since the repeated failure. Review the checkpoint before resuming automatic recovery.')
    }
    const suggestion = ready.suggestionId ? this.store.suggestion(ready.suggestionId) : undefined
    if (!suggestion || suggestion.status !== 'ready') return void this.review(ready.id, 'No validated suggestion was ready in time.')

    const claimed = this.store.transitionIntervention(ready.id, 'ready', 'issued', {
      deliveredAt: this.now().toISOString(),
      expiresAt: new Date(this.now().getTime() + RECOVERY_LIMITS.deliveryTimeoutMs).toISOString(),
    })
    if (!claimed) return // a duplicate callback already claimed it
    this.store.setSuggestionStatus(suggestion.id, 'delivered')
    return { response: { decision: 'block', reason: this.renderInstruction(suggestion, task) } }
  }

  /** Watches the session that received an instruction, inside the ingest transaction. */
  onEvent(taskId: string, sessionId: string, event: Pick<EventV1, 'kind'>) {
    if (event.kind !== 'file.change') return
    const issued = this.store
      .interventions(taskId)
      .find((i) => i.sessionId === sessionId && i.state === 'issued')
    if (issued) this.store.transitionIntervention(issued.id, 'issued', 'observing')
  }

  /** A verification started by a recovery intervention came back. */
  onVerification(report: VerificationReport, interventionId?: string) {
    if (!interventionId) return
    const intervention = this.store.intervention(interventionId)
    if (!intervention || intervention.state !== 'verifying') return
    if (report.state !== 'done') return this.review(intervention.id, 'The verification could not run, so recovery needs review.', report.id)
    if (report.verdict === 'verified') {
      const done = this.store.intervention(intervention.id)!
      this.store.updateIntervention({ ...done, state: 'verified', verificationId: report.id, note: 'Recovered: the same test now passes on the candidate.', updatedAt: this.now().toISOString() })
      this.store.resolveIncidents(intervention.sessionId, this.store.incident(intervention.incidentId)?.operation ?? '')
      this.changed(intervention.taskId)
      return
    }
    this.review(intervention.id, `The verification ended "${report.verdict}", so recovery needs review.`, report.id)
  }

  /** Stop recovery: cancels pending Codenix work. The host agent may still be running. */
  cancel(taskId: string): RecoveryStatus {
    const task = this.store.task(taskId)
    if (!task) throw new HttpError(404, 'not_found', 'That task was not found.')
    for (const intervention of this.store.interventions(taskId)) {
      if (ACTIVE.includes(intervention.state)) {
        this.cancelRow(intervention.id)
      }
    }
    if (task.mode !== 'assisted') this.store.setRecoveryMode(taskId, 'assisted')
    this.changed(taskId)
    return this.status(taskId)
  }

  /** Startup and read-time cleanup: expire deliveries whose window passed. Never resend. */
  tick(taskId: string) {
    const now = this.now().getTime()
    for (const intervention of this.store.interventions(taskId)) {
      if (intervention.state === 'suggesting' && now - Date.parse(intervention.updatedAt) > RECOVERY_LIMITS.deliveryTimeoutMs) {
        this.expire(intervention.id, 'The suggestion did not arrive in time. Manual recovery is still available.')
      }
      if ((intervention.state === 'issued' || intervention.state === 'observing') && intervention.expiresAt && now > Date.parse(intervention.expiresAt)) {
        this.review(intervention.id, 'The delivery window expired without a verified change.')
      }
    }
  }

  recoverAll() {
    for (const task of this.store.tasks()) if (!task.replay) this.tick(task.id)
  }

  private currentDigest(task: Task, incident: Incident): string {
    const workspace = this.store.workspace(task.workspaceId)
    if (!workspace) return incident.digest
    if (incident.paths.length) {
      return manifestDigest(incident.paths.map((path) => ({ path, sha256: hashFile(workspace.root, path) })))
    }
    return manifestDigest(manifest(workspace.root, task.scope))
  }

  /** A trusted template: criterion IDs, approved paths and concise facts. No raw log text. */
  private renderInstruction(suggestion: SuggestionRecord, task: Task): string {
    const criterion = task.criteria.find((c) => c.id === suggestion.payload.checkId)
    const text = `Codenix recovery instruction: ${suggestion.payload.hypothesis} Suggested next action: ${suggestion.payload.nextAction} Then confirm criterion ${suggestion.payload.checkId}${criterion ? `: ${criterion.text}` : ''}.${suggestion.payload.affectedPaths.length ? ` Files in scope: ${suggestion.payload.affectedPaths.join(', ')}.` : ''}`
    return text.length > 900 ? text.slice(0, 899) + '…' : text
  }

  private expire(id: string, note: string) {
    const current = this.store.intervention(id)
    if (!current || !ACTIVE.includes(current.state)) return
    this.store.updateIntervention({ ...current, state: 'expired', note, updatedAt: this.now().toISOString() })
    this.changed(current.taskId)
  }

  private review(id: string, note: string, verificationId?: string) {
    const current = this.store.intervention(id)
    if (!current || !ACTIVE.includes(current.state)) return
    this.store.updateIntervention({ ...current, state: 'needs_review', note, ...(verificationId ? { verificationId } : {}), updatedAt: this.now().toISOString() })
    this.changed(current.taskId)
  }

  private cancelRow(id: string) {
    const current = this.store.intervention(id)
    if (!current || !ACTIVE.includes(current.state)) return
    this.store.updateIntervention({
      ...current,
      state: 'cancelled',
      note: 'Stop recovery: pending Codenix work was cancelled. The host agent may still be running.',
      updatedAt: this.now().toISOString(),
    })
    this.changed(current.taskId)
  }
}
