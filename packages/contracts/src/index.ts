import { z } from 'zod'

export const AGENTS = ['claude', 'codex'] as const
export const EVENT_KINDS = ['start', 'tool.start', 'tool.end', 'file.change', 'stop', 'gap'] as const
export const OUTCOMES = ['ok', 'failed', 'cancelled', 'unknown'] as const

export const HostAgent = z.enum(AGENTS)
export type HostAgent = z.infer<typeof HostAgent>

export const TestCounts = z.object({
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
})
export type TestCounts = z.infer<typeof TestCounts>

/** What an adapter extracts from one host hook call. Nothing else leaves the bridge. */
export const Observation = z.object({
  kind: z.enum(EVENT_KINDS),
  tool: z.string().max(200).optional(),
  operation: z.string().max(2000).optional(),
  outcome: z.enum(OUTCOMES).optional(),
  exitCode: z.number().int().optional(),
  errorExcerpt: z.string().max(4096).optional(),
  outputExcerpt: z.string().max(4096).optional(),
  truncated: z.boolean().optional(),
  tests: TestCounts.optional(),
  /** Absolute on the wire; the daemon stores them relative to the workspace. */
  paths: z.array(z.string().max(4096)).max(200),
  note: z.string().max(500).optional(),
})
export type Observation = z.infer<typeof Observation>

export const HookEnvelope = z.object({
  v: z.literal(1),
  sourceKey: z.string().min(1).max(500),
  /** True when the host gave no stable identifier and the bridge generated one. */
  weakKey: z.boolean(),
  hostSessionId: z.string().min(1).max(200),
  cwd: z.string().min(1).max(4096),
  observation: Observation,
})
export type HookEnvelope = z.infer<typeof HookEnvelope>

export const EventV1 = Observation.extend({
  v: z.literal(1),
  id: z.uuid(),
  taskId: z.uuid(),
  sessionId: z.uuid(),
  agent: z.enum([...AGENTS, 'replay']),
  sourceKey: z.string(),
  weakKey: z.boolean(),
  seq: z.number().int().positive(),
  receivedAt: z.iso.datetime(),
  scopeDigest: z.string().optional(),
})
export type EventV1 = z.infer<typeof EventV1>

export type Criterion = { id: string; text: string }

export const CreateWorkspace = z.object({ path: z.string().min(1).max(4096) })
export const CreateTask = z.object({
  workspaceId: z.uuid(),
  objective: z.string().trim().min(3).max(500),
  criteria: z.array(z.string().trim().min(3).max(500)).min(1).max(20),
  base: z.string().trim().min(1).max(200).default('HEAD'),
  scope: z.array(z.string().trim().min(1).max(500)).max(100).default([]),
  // Automatic recovery is F08. It is rejected until the recovery controller exists.
  mode: z.literal('assisted').default('assisted'),
})
export const BindSession = z.object({ pendingId: z.uuid(), taskId: z.uuid() })

export type Workspace = { id: string; root: string; name: string; repoId: string; createdAt: string }
export type Task = {
  id: string
  workspaceId: string
  objective: string
  criteria: Criterion[]
  criteriaRevision: number
  baseSha: string
  branch: string | null
  scope: string[]
  mode: 'assisted'
  replay: boolean
  status: 'active' | 'closed'
  createdAt: string
  lastSeq: number
}
export type Session = {
  id: string
  taskId: string
  agent: EventV1['agent']
  hostSessionId: string
  firstSeen: string
  lastSeen: string
  /** True once a handoff or resume archived this writer. Archived sessions are never attached to again. */
  archived: boolean
  stats: { toolCalls: number; failed: number; gaps: number; lastTests: TestCounts | null }
}
/** An agent session Codenix saw but could not attach to exactly one active task. */
export type PendingSession = {
  id: string
  workspaceId: string
  agent: HostAgent
  hostSessionId: string
  firstSeen: string
  lastSeen: string
  skipped: number
}
export type TaskDetail = { task: Task; workspace: Workspace; sessions: Session[]; pending: PendingSession[] }
export type ApiError = { error: { code: string; message: string; requestId: string } }

// Incidents (F02)

export const INCIDENT_STATUSES = ['open', 'resolved', 'dismissed'] as const
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number]

export type Incident = {
  id: string
  taskId: string
  sessionId: string
  /** Hash of session, normalized operation, normalized error and file digest. One streak, one signature. */
  signature: string
  operation: string
  /** Short readable form of the normalized error. */
  error: string
  digest: string
  paths: string[]
  confidence: 'high' | 'low'
  firstEventId: string
  lastEventId: string
  firstAt: string
  lastAt: string
  count: number
  status: IncidentStatus
  /** True when the developer muted this signature for the session. */
  muted: boolean
  evidenceIds: string[]
  why: string
  createdAt: string
}
export type IncidentDetail = { incident: Incident; evidence: EventV1[] }
export const IncidentAction = z.object({ action: z.enum(['dismiss', 'mute', 'suggest', 'send', 'cancel']) })

// Checkpoints (F04)

export const CHECKPOINT_TRIGGERS = ['task.start', 'incident', 'pre-intervention', 'handoff', 'verification', 'manual'] as const
export type CheckpointTrigger = (typeof CHECKPOINT_TRIGGERS)[number]
export const CRITERION_STATUSES = ['pending', 'verified', 'failed', 'unproven'] as const
export type CriterionStatus = (typeof CRITERION_STATUSES)[number]

export type PathHash = { path: string; sha256: string | null }

export type FailedAttempt = {
  incidentId: string | null
  operation: string
  error: string
  count: number
  eventIds: string[]
}

/** Deterministic memory. Everything under `observed` is derived from stored events; `proposed` is a suggestion. */
export type CheckpointPayload = {
  v: 1
  repoId: string
  baseSha: string
  taskId: string
  seq: number
  trigger: CheckpointTrigger
  createdAt: string
  objective: string
  criteria: { id: string; text: string; status: CriterionStatus }[]
  observed: {
    decisions: { text: string; evidenceIds: string[] }[]
    completed: { text: string; evidenceIds: string[] }[]
    failedAttempts: FailedAttempt[]
    paths: PathHash[]
    lastTest: { passed: number; failed: number; total: number; eventId: string; at: string } | null
    openRisks: string[]
  }
  proposed: {
    nextAction: string
    nextCheck: string | null
  }
  digest: string
}
export type CheckpointMeta = {
  id: string
  taskId: string
  seq: number
  trigger: CheckpointTrigger
  digest: string
  parentId: string | null
  createdAt: string
}
export type DriftStatus = 'unchanged' | 'modified' | 'added' | 'deleted'
export type DriftEntry = { path: string; status: DriftStatus; recorded: string | null; current: string | null }
export type Drift = { checkpointId: string; seq: number; drift: boolean; entries: DriftEntry[] }
export type CheckpointView = { meta: CheckpointMeta; payload: CheckpointPayload; drift: Drift }
export const CreateCheckpoint = z.object({ trigger: z.literal('manual').default('manual') })

// Handoff (F05)

export const HANDOFF_KIND = 'codenix.handoff' as const
export const HANDOFF_MAX_BYTES = 256 * 1024

export type HandoffFrom = { agent: EventV1['agent']; sessionId: string; hostSessionId: string }
export type HandoffBundle = {
  v: 1
  kind: typeof HANDOFF_KIND
  createdAt: string
  to: HostAgent
  from: HandoffFrom
  task: { id: string; objective: string; criteria: Criterion[]; baseSha: string; branch: string | null; scope: string[]; mode: 'assisted' }
  repo: { repoId: string; baseSha: string }
  checkpoint: { seq: number; digest: string; createdAt: string; payload: CheckpointPayload }
  remainingCriteria: Criterion[]
  failedAttempts: FailedAttempt[]
  drift: { drift: boolean; entries: DriftEntry[] }
  brief: string
  digest: string
}
export type HandoffMeta = {
  id: string
  taskId: string
  to: HostAgent
  checkpointSeq: number
  checkpointDigest: string
  bundleDigest: string
  status: 'exported' | 'reviewed' | 'consumed'
  drift: boolean
  brief: string
  createdAt: string
  consumedAt: string | null
}
export type HandoffExport = { bundle: HandoffBundle; markdown: string }
export type HandoffPreview = {
  to: HostAgent
  checkpointSeq: number
  checkpointDigest: string
  remainingCriteria: Criterion[]
  failedAttempts: FailedAttempt[]
  drift: Drift
  markdown: string
}
export type HandoffValidation =
  | { ok: false; code: string; message: string }
  | {
      ok: true
      to: HostAgent
      objective: string
      remainingCriteria: Criterion[]
      failedAttempts: FailedAttempt[]
      drift: Drift
      checkpointSeq: number
      checkpointDigest: string
      existingTask: string | null
      markdown: string
    }
export type HandoffImport = { taskId: string; handoffId: string; mode: 'assisted'; drift: boolean; to: HostAgent }

export const HandoffTarget = z.object({ to: HostAgent })
export const HandoffImportRequest = z.object({
  text: z.string().min(1),
  repo: z.string().min(1).max(4096),
  reviewed: z.literal(true),
})
export const HandoffValidateRequest = z.object({ text: z.string().min(1), repo: z.string().min(1).max(4096) })

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/)
const IsoDate = z.iso.datetime()
const PathHashSchema = z.object({ path: z.string().max(4096), sha256: Sha256.nullable() })
const CriterionSchema = z.object({ id: z.string().max(20), text: z.string().max(500) })
const FailedAttemptSchema = z.object({
  incidentId: z.uuid().nullable(),
  operation: z.string().max(2000),
  error: z.string().max(2000),
  count: z.number().int().min(1).max(100_000),
  eventIds: z.array(z.uuid()).max(500),
})
const DriftEntrySchema = z.object({
  path: z.string().max(4096),
  status: z.enum(['unchanged', 'modified', 'added', 'deleted']),
  recorded: Sha256.nullable(),
  current: Sha256.nullable(),
})

export const CheckpointPayloadSchema = z.object({
  v: z.literal(1),
  repoId: Sha256,
  baseSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  taskId: z.uuid(),
  seq: z.number().int().min(1).max(1_000_000),
  trigger: z.enum(CHECKPOINT_TRIGGERS),
  createdAt: IsoDate,
  objective: z.string().max(500),
  criteria: z.array(CriterionSchema.extend({ status: z.enum(CRITERION_STATUSES) })).max(20),
  observed: z.object({
    decisions: z.array(z.object({ text: z.string().max(1000), evidenceIds: z.array(z.uuid()).max(200) })).max(100),
    completed: z.array(z.object({ text: z.string().max(1000), evidenceIds: z.array(z.uuid()).max(200) })).max(100),
    failedAttempts: z.array(FailedAttemptSchema).max(100),
    paths: z.array(PathHashSchema).max(20_000),
    lastTest: z
      .object({
        passed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
        eventId: z.uuid(),
        at: IsoDate,
      })
      .nullable(),
    openRisks: z.array(z.string().max(1000)).max(100),
  }),
  proposed: z.object({ nextAction: z.string().max(1000), nextCheck: z.string().max(1000).nullable() }),
  digest: Sha256,
})

export const HandoffBundleSchema = z.object({
  v: z.literal(1),
  kind: z.literal(HANDOFF_KIND),
  createdAt: IsoDate,
  to: HostAgent,
  from: z.object({ agent: z.enum([...AGENTS, 'replay']), sessionId: z.uuid(), hostSessionId: z.string().max(200) }),
  task: z.object({
    id: z.uuid(),
    objective: z.string().max(500),
    criteria: z.array(CriterionSchema).max(20),
    baseSha: z.string().regex(/^[0-9a-f]{40,64}$/),
    branch: z.string().max(300).nullable(),
    scope: z.array(z.string().max(500)).max(100),
    // An export can only ever describe assisted mode. Automatic mode is refused on import.
    mode: z.literal('assisted'),
  }),
  repo: z.object({ repoId: Sha256, baseSha: z.string().regex(/^[0-9a-f]{40,64}$/) }),
  checkpoint: z.object({ seq: z.number().int().min(1).max(1_000_000), digest: Sha256, createdAt: IsoDate, payload: CheckpointPayloadSchema }),
  remainingCriteria: z.array(CriterionSchema).max(20),
  failedAttempts: z.array(FailedAttemptSchema).max(100),
  drift: z.object({ drift: z.boolean(), entries: z.array(DriftEntrySchema).max(20_000) }),
  brief: z.string().max(64 * 1024),
  digest: Sha256,
})
