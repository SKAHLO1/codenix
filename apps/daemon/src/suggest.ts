import { randomUUID } from 'node:crypto'
import type { Incident, SuggestionRecord } from '@codenix/contracts'
import { MAX_MODEL_CALLS_PER_TASK, type CaseProvider, type IncidentFacts, type SuggestionProvider, inputDigest } from '@codenix/nexus'
import type { Store } from '@codenix/storage'
import { HttpError } from './errors'
import { manifestFiles } from './git'

/** File names offered to the model when the failing command names none itself. */
const MAX_SCOPE_PATHS = 20

export type ProviderChoice = { provider: SuggestionProvider & CaseProvider; live: boolean }

/**
 * F03 wiring. One provider per daemon: the Fireworks client when a server-only key is
 * configured, otherwise a clearly labeled fixture. Results are validated and cached by
 * the approved input digest, with a hard budget of model calls per task.
 */
export class Suggestions {
  constructor(
    private readonly store: Store,
    private readonly now: () => Date,
    private readonly newId: () => string = randomUUID,
    private readonly provider: SuggestionProvider & CaseProvider,
  ) {}

  factsOf(incident: Incident): IncidentFacts {
    const task = this.store.task(incident.taskId)
    if (!task) throw new HttpError(404, 'not_found', 'That task was not found.')
    // A failing test command usually names no file, and the model may only cite paths it was given.
    const workspace = this.store.workspace(task.workspaceId)
    const scoped = workspace && task.scope.length && !task.replay ? manifestFiles(workspace.root, task.scope).slice(0, MAX_SCOPE_PATHS) : []
    return {
      incident: {
        id: incident.id,
        operation: incident.operation,
        error: incident.error,
        digest: incident.digest,
        count: incident.count,
        evidenceIds: incident.evidenceIds,
        paths: incident.paths.length ? incident.paths : scoped,
        confidence: incident.confidence,
      },
      objective: task.objective,
      criteria: task.criteria,
      scope: task.scope,
    }
  }

  async request(incident: Incident): Promise<SuggestionRecord> {
    const facts = this.factsOf(incident)
    const digest = inputDigest(facts)
    // Cached by approved input digest and prompt version: the same incident is not re-billed.
    const cached = this.store.cachedSuggestion(incident.id, digest)
    if (cached) return cached

    if (this.provider.live && this.store.countModelCalls(incident.taskId) >= MAX_MODEL_CALLS_PER_TASK) {
      throw new HttpError(429, 'budget_exhausted', `This task already used its ${MAX_MODEL_CALLS_PER_TASK} model calls. Manual recovery is still available.`)
    }
    const outcome = await this.provider.suggest(facts)
    const record: SuggestionRecord = {
      id: this.newId(),
      taskId: incident.taskId,
      incidentId: incident.id,
      source: this.provider.source,
      inputDigest: digest,
      payload: { hypothesis: '', evidenceIds: [], nextAction: '', checkId: '', affectedPaths: [] },
      status: outcome.ok ? 'ready' : 'rejected',
      note: outcome.ok ? (outcome.note ?? null) : outcome.note,
      createdAt: this.now().toISOString(),
    }
    if (outcome.ok) record.payload = outcome.suggestion
    else {
      // Rejected responses are kept so a recycled attempt cannot be re-delivered later.
      record.payload = {
        hypothesis: 'Rejected response (not shown as a suggestion).',
        evidenceIds: facts.incident.evidenceIds.slice(0, 1),
        nextAction: outcome.message,
        checkId: facts.criteria[0]?.id ?? 'none',
        affectedPaths: facts.incident.paths.slice(0, 1),
      }
    }
    this.store.insertSuggestion(record)
    if (!outcome.ok) throw new HttpError(502, outcome.code, outcome.message)
    return record
  }

  /** An explicit dismiss expires the cached suggestion so the next request regenerates. */
  dismiss(id: string) {
    this.store.setSuggestionStatus(id, 'expired')
  }
}
