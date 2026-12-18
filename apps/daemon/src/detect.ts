import type { EventV1, Task, Workspace } from '@codenix/contracts'
import { incidentKey, reduce, type DetectorState, type OpenIncident } from '@codenix/core'
import type { Store } from '@codenix/storage'
import { relevantDigest } from './manifest'

/**
 * Wires the pure F02 detector to storage. `process` runs inside the ingest transaction,
 * so an event and any incident it opens or resolves are committed together.
 */
export class Detector {
  constructor(
    private readonly store: Store,
    private readonly now: () => Date,
    private readonly newId: () => string,
  ) {}

  process(task: Task, workspace: Workspace, event: EventV1): { incidentOpened: boolean; incidentId?: string } {
    // The sample replay is made up; it must never produce a real incident.
    if (workspace.repoId === 'replay' || task.replay) return { incidentOpened: false }

    const state = this.load(task.id)
    const relevant = relevantDigest(workspace.root, task, event)
    const { state: next, effects } = reduce(
      state,
      { event, digest: relevant.digest, paths: relevant.paths, confidence: relevant.confidence },
      { now: this.now, newId: this.newId },
    )

    this.store.replaceAttempts(
      task.id,
      event.sessionId,
      next.attempts.filter((a) => a.sessionId === event.sessionId),
    )

    let incidentOpened = false
    let incidentId: string | undefined
    for (const effect of effects) {
      if (effect.type === 'resolve') {
        this.store.resolveIncidents(effect.sessionId, effect.operation)
        continue
      }
      const existing = this.store.incident(effect.incident.id)
      if (existing) {
        this.store.updateIncident({
          ...existing,
          operation: effect.incident.operation,
          error: effect.error,
          digest: effect.incident.digest,
          paths: effect.paths,
          confidence: effect.confidence,
          lastEventId: effect.lastEventId,
          lastAt: effect.lastAt,
          count: effect.incident.count,
          evidenceIds: effect.incident.evidenceIds,
          why: effect.why,
        })
      } else {
        this.store.insertIncident({
          id: effect.incident.id,
          taskId: task.id,
          sessionId: effect.incident.sessionId,
          signature: effect.incident.signature,
          operation: effect.incident.operation,
          error: effect.error,
          digest: effect.incident.digest,
          paths: effect.paths,
          confidence: effect.confidence,
          firstEventId: effect.incident.firstEventId,
          lastEventId: effect.lastEventId,
          firstAt: effect.incident.firstAt,
          lastAt: effect.lastAt,
          count: effect.incident.count,
          status: 'open',
          muted: false,
          evidenceIds: effect.incident.evidenceIds,
          why: effect.why,
          createdAt: effect.incident.firstAt,
        })
        incidentOpened = true
        incidentId = effect.incident.id
      }
    }
    return { incidentOpened, incidentId }
  }

  private load(taskId: string): DetectorState {
    return {
      attempts: this.store.detectorAttempts(taskId),
      // Duplicate deliveries are dropped by the event table before the detector sees them.
      processed: [],
      mutes: this.store.mutes(taskId).map((m) => incidentKey(m.sessionId, m.signature)),
      open: this.store.openIncidents(taskId).map<OpenIncident>((i) => ({
        id: i.id,
        sessionId: i.sessionId,
        signature: i.signature,
        operation: i.operation,
        digest: i.digest,
        firstEventId: i.firstEventId,
        firstAt: i.firstAt,
        count: i.count,
        evidenceIds: i.evidenceIds,
      })),
      dismissed: this.store.dismissedIncidents(taskId).map((i) => ({
        id: i.id,
        sessionId: i.sessionId,
        signature: i.signature,
        operation: i.operation,
      })),
    }
  }
}
