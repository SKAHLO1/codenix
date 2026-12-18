import type { EventV1 } from '@codenix/contracts'
import { canonicalJson, sha256Hex } from './canonical'
import { normalizeError, normalizeOperation, summarizeError } from './normalize'

export const DETECT_THRESHOLD = 3
export const DETECT_WINDOW_MS = 120_000

export type DetectorConfig = {
  threshold?: number
  windowMs?: number
  /** Extra operation texts or executable prefixes treated as intentional polling. */
  polling?: string[]
}

export type DetectorAttempt = {
  eventId: string
  sessionId: string
  operation: string
  signature: string
  error: string
  digest: string
  at: string
  paths: string[]
}

/** An incident as the detector knows it. The daemon adds display fields when it stores it. */
export type OpenIncident = {
  id: string
  sessionId: string
  signature: string
  operation: string
  digest: string
  firstEventId: string
  firstAt: string
  count: number
  evidenceIds: string[]
}

export type DismissedIncident = { id: string; sessionId: string; signature: string; operation: string }

export type DetectorState = {
  attempts: DetectorAttempt[]
  /** Event IDs already seen, so a duplicate delivery can never be counted twice. */
  processed: string[]
  /** `${sessionId}:${signature}` pairs the developer muted for the session. */
  mutes: string[]
  open: OpenIncident[]
  /** Dismissed (not muted) incidents. They stay closed while their streak is still inside the window. */
  dismissed: DismissedIncident[]
}

export const emptyDetectorState = (): DetectorState => ({ attempts: [], processed: [], mutes: [], open: [], dismissed: [] })

export type DetectorEvent = Pick<
  EventV1,
  'id' | 'sessionId' | 'taskId' | 'kind' | 'outcome' | 'tool' | 'operation' | 'errorExcerpt' | 'outputExcerpt' | 'paths' | 'receivedAt' | 'tests'
>

export type DetectorInput = {
  event: DetectorEvent
  /** SHA-256 over the relevant path/content pairs, read locally by the daemon. */
  digest?: string
  paths?: string[]
  confidence?: 'high' | 'low'
}

export type IncidentEffect = {
  type: 'incident'
  action: 'open' | 'update'
  incident: OpenIncident
  error: string
  paths: string[]
  confidence: 'high' | 'low'
  why: string
  lastEventId: string
  lastAt: string
}
export type ResolveEffect = { type: 'resolve'; sessionId: string; operation: string }
export type DetectorEffect = IncidentEffect | ResolveEffect

export type DetectorDeps = { now: () => Date; newId: () => string; config?: DetectorConfig }

const PROCESSED_LIMIT = 1000

export const incidentKey = (sessionId: string, signature: string) => `${sessionId}:${signature}`

/**
 * Pure decision logic for F02. Given the state so far and one event (with its file digest
 * already computed by the caller), returns the next state and what should change.
 * No I/O, no clock reads: time and IDs come from `deps`.
 */
export function reduce(
  state: DetectorState,
  input: DetectorInput,
  deps: DetectorDeps,
): { state: DetectorState; effects: DetectorEffect[] } {
  const threshold = deps.config?.threshold ?? DETECT_THRESHOLD
  const windowMs = deps.config?.windowMs ?? DETECT_WINDOW_MS
  const now = deps.now()
  const nowMs = now.getTime()
  const nowIso = now.toISOString()

  // Drop attempts that fell out of the window. A streak only counts inside it.
  let attempts = state.attempts.filter((a) => nowMs - Date.parse(a.at) <= windowMs)
  let open = state.open
  // A dismissal only holds while its streak is still inside the window.
  let dismissed = state.dismissed.filter((d) => attempts.some((a) => a.sessionId === d.sessionId && a.signature === d.signature))
  const processed = state.processed
  const { event } = input

  // Transport duplicates and replays of an event already handled add nothing.
  if (processed.includes(event.id)) return { state: { ...state, attempts, open, dismissed }, effects: [] }

  const nextProcessed = [...processed, event.id].slice(-PROCESSED_LIMIT)
  const base = { ...state, attempts, open, dismissed, processed: nextProcessed }
  const done = (effects: DetectorEffect[] = []) => ({ state: { ...base, attempts, open, dismissed }, effects })

  if (event.kind !== 'tool.end') return done()
  // Cancellations and unknown outcomes (Codex shell results have no exit status) are never failures.
  if (event.outcome !== 'ok' && event.outcome !== 'failed') return done()

  const op = normalizeOperation(event.operation ?? event.tool ?? '')
  if (!op.text || op.ignored) return done()
  if (deps.config?.polling?.some((p) => op.text === p || op.text.startsWith(p + ' ') || op.executable === p)) return done()

  if (event.outcome === 'ok') {
    // An equivalent operation succeeded: clear its streak and resolve its repeat alert.
    const stillOpen = open.some((i) => i.sessionId === event.sessionId && i.operation === op.text)
    attempts = attempts.filter((a) => !(a.sessionId === event.sessionId && a.operation === op.text))
    dismissed = dismissed.filter((d) => !(d.sessionId === event.sessionId && d.operation === op.text))
    if (!stillOpen) return done()
    open = open.filter((i) => !(i.sessionId === event.sessionId && i.operation === op.text))
    return done([{ type: 'resolve', sessionId: event.sessionId, operation: op.text }])
  }

  // Failed. Without a file digest the detector does not guess; automatic action is disabled.
  if (!input.digest) return done()
  if (attempts.some((a) => a.eventId === event.id)) return done()

  const rawError = event.errorExcerpt ?? event.outputExcerpt ?? ''
  const normalizedError = normalizeError(rawError)
  const error = summarizeError(rawError)
  // Signature covers the session, the normalized operation, the normalized error and the file digest.
  const signature = sha256Hex(canonicalJson({ sessionId: event.sessionId, operation: op.text, error: normalizedError, fileDigest: input.digest }))
  const at = nowIso
  const paths = input.paths ?? []
  attempts = [
    ...attempts,
    { eventId: event.id, sessionId: event.sessionId, operation: op.text, signature, error, digest: input.digest, at, paths },
  ]

  const streak = attempts.filter((a) => a.sessionId === event.sessionId && a.signature === signature)
  if (streak.length < threshold) return done()

  // Muted signatures never alert again in that session.
  if (state.mutes.includes(incidentKey(event.sessionId, signature))) return done()

  const evidenceIds = streak.map((a) => a.eventId)
  const why = `${streak.length} matching ${streak.length === 1 ? 'failure' : 'failures'} of "${op.text}" with the same error and file contents within ${Math.round(windowMs / 1000)} seconds.`
  const existing = open.find((i) => i.sessionId === event.sessionId && i.signature === signature)
  if (existing) {
    const incident: OpenIncident = { ...existing, count: streak.length, evidenceIds }
    open = open.map((i) => (i.id === existing.id ? incident : i))
    return done([{ type: 'incident', action: 'update', incident, error, paths, confidence: input.confidence ?? 'high', why, lastEventId: event.id, lastAt: at }])
  }
  // A dismissed incident stays dismissed while its streak is still in the window.
  if (dismissed.some((d) => d.sessionId === event.sessionId && d.signature === signature)) return done()

  const incident: OpenIncident = {
    id: deps.newId(),
    sessionId: event.sessionId,
    signature,
    operation: op.text,
    digest: input.digest,
    firstEventId: streak[0]!.eventId,
    firstAt: streak[0]!.at,
    count: streak.length,
    evidenceIds,
  }
  open = [...open, incident]
  return done([{ type: 'incident', action: 'open', incident, error, paths, confidence: input.confidence ?? 'high', why, lastEventId: event.id, lastAt: at }])
}
