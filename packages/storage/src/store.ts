import { randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type {
  CheckpointMeta,
  CheckpointPayload,
  EventV1,
  HandoffMeta,
  HostAgent,
  Incident,
  Intervention,
  Observation,
  PendingSession,
  RecoveryMode,
  Session,
  SuggestionRecord,
  Task,
  TestCounts,
  VerificationReport,
  Workspace,
} from '@codenix/contracts'
import { MIGRATIONS } from './migrations'

type Row = Record<string, SQLInputValue>
/** A brief bound to a session that has been idle this long may be rebound to a new session. */
export const HANDOFF_REBIND_IDLE_MS = 15 * 60 * 1000
export type NewEvent = { sourceKey: string; weakKey: boolean; observation: Observation }
export type StoreOptions = { now?: () => Date; newId?: () => string }
/** One failed attempt as the detector keeps it, inside the current streak window. */
export type StoredAttempt = {
  eventId: string
  sessionId: string
  operation: string
  signature: string
  error: string
  digest: string
  at: string
  paths: string[]
}
export type StoredHandoff = HandoffMeta

/** The only writer. Synchronous, so every method body is serialized within the daemon. */
export class Store {
  private readonly db: DatabaseSync
  private readonly now: () => string
  private readonly newId: () => string
  private depth = 0

  constructor(path: string, { now = () => new Date(), newId = randomUUID }: StoreOptions = {}) {
    this.now = () => now().toISOString()
    this.newId = newId
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;')
    this.migrate()
  }

  private migrate() {
    const version = Number(this.get('PRAGMA user_version')!.user_version)
    if (version > MIGRATIONS.length) throw new Error('This data directory was created by a newer version of Codenix.')
    MIGRATIONS.slice(version).forEach((sql, i) =>
      this.tx(() => {
        this.db.exec(sql)
        this.db.exec(`PRAGMA user_version = ${version + i + 1}`)
      }),
    )
  }

  close() {
    this.db.close()
  }

  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this.depth++
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    } finally {
      this.depth--
    }
  }

  private get(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as Row | undefined
  }
  private all(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as Row[]
  }
  private run(sql: string, ...args: SQLInputValue[]) {
    return Number(this.db.prepare(sql).run(...args).changes)
  }

  // Workspaces

  upsertWorkspace(input: { root: string; name: string; repoId: string }): Workspace {
    this.run(
      `INSERT INTO workspaces (id, root, name, repo_id, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (root) DO UPDATE SET name = excluded.name, repo_id = excluded.repo_id`,
      this.newId(), input.root, input.name, input.repoId, this.now(),
    )
    return toWorkspace(this.get('SELECT * FROM workspaces WHERE root = ?', input.root)!)
  }
  workspaces(): Workspace[] {
    return this.all('SELECT * FROM workspaces ORDER BY created_at').map(toWorkspace)
  }
  workspace(id: string): Workspace | undefined {
    const row = this.get('SELECT * FROM workspaces WHERE id = ?', id)
    return row && toWorkspace(row)
  }

  // Tasks

  createTask(input: Omit<Task, 'id' | 'criteria' | 'criteriaRevision' | 'status' | 'createdAt' | 'lastSeq' | 'policyVersion'> & { criteria: string[] }): Task {
    const id = this.newId()
    const criteria = input.criteria.map((text, i) => ({ id: `c${i + 1}`, text }))
    this.run(
      `INSERT INTO tasks (id, workspace_id, objective, criteria, base_sha, branch, scope, mode, replay, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      id, input.workspaceId, input.objective, JSON.stringify(criteria), input.baseSha, input.branch,
      JSON.stringify(input.scope), input.mode, input.replay ? 1 : 0, this.now(),
    )
    return this.task(id)!
  }
  task(id: string): Task | undefined {
    const row = this.get('SELECT * FROM tasks WHERE id = ?', id)
    return row && toTask(row)
  }
  tasks(): Task[] {
    return this.all('SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC').map(toTask)
  }
  activeTasks(workspaceId: string): Task[] {
    return this.all("SELECT * FROM tasks WHERE workspace_id = ? AND status = 'active'", workspaceId).map(toTask)
  }
  closeTask(id: string) {
    this.run("UPDATE tasks SET status = 'closed' WHERE id = ?", id)
  }
  reopenTask(id: string) {
    this.run("UPDATE tasks SET status = 'active' WHERE id = ?", id)
  }
  /** Changes the recovery mode and bumps the policy version so in-flight instructions go stale. */
  setRecoveryMode(id: string, mode: RecoveryMode): number {
    this.run('UPDATE tasks SET mode = ?, policy_version = policy_version + 1 WHERE id = ?', mode, id)
    return Number(this.get('SELECT policy_version FROM tasks WHERE id = ?', id)!.policy_version)
  }
  deleteTask(id: string) {
    this.run('DELETE FROM tasks WHERE id = ?', id)
  }

  // Sessions and events

  activeSession(workspaceId: string, agent: string, hostSessionId: string): { id: string; taskId: string } | undefined {
    const row = this.get(
      `SELECT s.id, s.task_id FROM sessions s JOIN tasks t ON t.id = s.task_id
       WHERE t.workspace_id = ? AND t.status = 'active' AND s.agent = ? AND s.host_session_id = ? AND s.archived_at IS NULL
       ORDER BY s.last_seen DESC LIMIT 1`,
      workspaceId, agent, hostSessionId,
    )
    return row && { id: String(row.id), taskId: String(row.task_id) }
  }

  createSession(taskId: string, agent: EventV1['agent'], hostSessionId: string): string {
    const now = this.now()
    // A host session that comes back after being archived by a handoff resumes its old row.
    const existing = this.get('SELECT id FROM sessions WHERE task_id = ? AND agent = ? AND host_session_id = ?', taskId, agent, hostSessionId)
    if (existing) {
      this.run('UPDATE sessions SET archived_at = NULL, last_seen = ? WHERE id = ?', now, String(existing.id))
      return String(existing.id)
    }
    const id = this.newId()
    this.run(
      'INSERT INTO sessions (id, task_id, agent, host_session_id, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)',
      id, taskId, agent, hostSessionId, now, now,
    )
    return id
  }

  /** Archives every current writer on a task. A handoff calls this before binding the next session. */
  archiveSessions(taskId: string): number {
    return this.run('UPDATE sessions SET archived_at = ? WHERE task_id = ? AND archived_at IS NULL', this.now(), taskId)
  }

  /** The most recent active session of one agent in a workspace. Used by the test wrapper. */
  latestActiveSession(workspaceId: string, agent: string): { id: string; taskId: string; hostSessionId: string } | undefined {
    const row = this.get(
      `SELECT s.id, s.task_id, s.host_session_id FROM sessions s JOIN tasks t ON t.id = s.task_id
       WHERE t.workspace_id = ? AND t.status = 'active' AND s.agent = ? AND s.archived_at IS NULL
       ORDER BY s.last_seen DESC LIMIT 1`,
      workspaceId, agent,
    )
    return row && { id: String(row.id), taskId: String(row.task_id), hostSessionId: String(row.host_session_id) }
  }

  /** Returns undefined when this delivery was already recorded. */
  appendEvent(sessionId: string, input: NewEvent): EventV1 | undefined {
    return this.tx(() => {
      if (this.get('SELECT 1 FROM events WHERE session_id = ? AND source_key = ?', sessionId, input.sourceKey)) return undefined
      const session = this.get('SELECT task_id, agent FROM sessions WHERE id = ?', sessionId)
      if (!session) throw new Error('Unknown session')
      const taskId = String(session.task_id)
      const { last_seq } = this.get('UPDATE tasks SET last_seq = last_seq + 1 WHERE id = ? RETURNING last_seq', taskId)!
      const event: EventV1 = {
        ...input.observation,
        v: 1,
        id: this.newId(),
        taskId,
        sessionId,
        agent: session.agent as EventV1['agent'],
        sourceKey: input.sourceKey,
        weakKey: input.weakKey,
        seq: Number(last_seq),
        receivedAt: this.now(),
      }
      this.run(
        'INSERT INTO events (id, task_id, session_id, seq, source_key, kind, outcome, received_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        event.id, taskId, sessionId, event.seq, event.sourceKey, event.kind, event.outcome ?? null, event.receivedAt, JSON.stringify(event),
      )
      this.run('UPDATE sessions SET last_seen = ? WHERE id = ?', event.receivedAt, sessionId)
      return event
    })
  }

  eventsAfter(taskId: string, after: number, limit: number): EventV1[] {
    return this.all('SELECT body FROM events WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?', taskId, after, limit).map(toEvent)
  }

  /** A page of history in ascending order, ending just before `before`. */
  eventsBefore(taskId: string, before: number, limit: number, sessionId?: string): EventV1[] {
    const filter = sessionId ? 'AND session_id = ?' : ''
    const args = sessionId ? [taskId, before, sessionId, limit] : [taskId, before, limit]
    return this.all(`SELECT body FROM events WHERE task_id = ? AND seq < ? ${filter} ORDER BY seq DESC LIMIT ?`, ...args)
      .map(toEvent)
      .reverse()
  }

  /** True when events after this cursor have been removed, so a client must reload. */
  cursorExpired(task: Task, after: number): boolean {
    if (after >= task.lastSeq) return after > task.lastSeq
    const first = this.get('SELECT MIN(seq) AS seq FROM events WHERE task_id = ?', task.id)!.seq
    return after + 1 < Number(first ?? task.lastSeq + 1)
  }

  eventsByIds(ids: string[]): EventV1[] {
    if (!ids.length) return []
    const rows = this.all(`SELECT body FROM events WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY seq`, ...ids)
    return rows.map(toEvent)
  }

  sessions(taskId: string): Session[] {
    return this.all(
      `SELECT s.*,
         (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id AND e.kind IN ('tool.end', 'file.change')) AS tool_calls,
         (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id AND e.outcome = 'failed') AS failed,
         (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id AND e.kind = 'gap') AS gaps,
         (SELECT json_extract(e.body, '$.tests') FROM events e
            WHERE e.session_id = s.id AND json_extract(e.body, '$.tests') IS NOT NULL ORDER BY e.seq DESC LIMIT 1) AS tests
       FROM sessions s WHERE s.task_id = ? ORDER BY s.first_seen, s.rowid`,
      taskId,
    ).map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      agent: r.agent as Session['agent'],
      hostSessionId: String(r.host_session_id),
      firstSeen: String(r.first_seen),
      lastSeen: String(r.last_seen),
      archived: r.archived_at !== null && r.archived_at !== undefined,
      stats: {
        toolCalls: Number(r.tool_calls),
        failed: Number(r.failed),
        gaps: Number(r.gaps),
        lastTests: r.tests ? (JSON.parse(String(r.tests)) as TestCounts) : null,
      },
    }))
  }

  // Sessions waiting for a task

  notePending(workspaceId: string, agent: HostAgent, hostSessionId: string) {
    const now = this.now()
    this.run(
      `INSERT INTO pending_sessions VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (workspace_id, agent, host_session_id) DO UPDATE SET skipped = skipped + 1, last_seen = excluded.last_seen`,
      this.newId(), workspaceId, agent, hostSessionId, now, now,
    )
  }
  pending(workspaceId: string): PendingSession[] {
    return this.all('SELECT * FROM pending_sessions WHERE workspace_id = ? ORDER BY last_seen DESC', workspaceId).map(toPending)
  }
  pendingById(id: string): PendingSession | undefined {
    const row = this.get('SELECT * FROM pending_sessions WHERE id = ?', id)
    return row && toPending(row)
  }
  takePending(workspaceId: string, agent: string, hostSessionId: string): number {
    const row = this.get(
      'DELETE FROM pending_sessions WHERE workspace_id = ? AND agent = ? AND host_session_id = ? RETURNING skipped',
      workspaceId, agent, hostSessionId,
    )
    return Number(row?.skipped ?? 0)
  }

  // Incidents (F02)

  insertIncident(i: Incident) {
    this.run(
      `INSERT INTO incidents (id, task_id, session_id, signature, operation, error, digest, paths, confidence,
         first_event_id, last_event_id, first_at, last_at, count, status, muted, evidence_ids, why, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      i.id, i.taskId, i.sessionId, i.signature, i.operation, i.error, i.digest, JSON.stringify(i.paths), i.confidence,
      i.firstEventId, i.lastEventId, i.firstAt, i.lastAt, i.count, i.status, i.muted ? 1 : 0,
      JSON.stringify(i.evidenceIds), i.why, i.createdAt,
    )
  }
  updateIncident(i: Incident) {
    this.run(
      `UPDATE incidents SET operation = ?, error = ?, digest = ?, paths = ?, confidence = ?, last_event_id = ?, last_at = ?,
         count = ?, evidence_ids = ?, why = ? WHERE id = ?`,
      i.operation, i.error, i.digest, JSON.stringify(i.paths), i.confidence, i.lastEventId, i.lastAt,
      i.count, JSON.stringify(i.evidenceIds), i.why, i.id,
    )
  }
  incident(id: string): Incident | undefined {
    const row = this.get('SELECT * FROM incidents WHERE id = ?', id)
    return row && toIncident(row)
  }
  incidents(taskId: string): Incident[] {
    return this.all("SELECT * FROM incidents WHERE task_id = ? ORDER BY status = 'open' DESC, last_at DESC, rowid DESC", taskId).map(toIncident)
  }
  openIncidents(taskId: string): Incident[] {
    return this.all("SELECT * FROM incidents WHERE task_id = ? AND status = 'open'", taskId).map(toIncident)
  }
  dismissedIncidents(taskId: string): Incident[] {
    return this.all("SELECT * FROM incidents WHERE task_id = ? AND status = 'dismissed' AND muted = 0", taskId).map(toIncident)
  }
  resolveIncidents(sessionId: string, operation: string): number {
    return this.run("UPDATE incidents SET status = 'resolved' WHERE session_id = ? AND operation = ? AND status = 'open'", sessionId, operation)
  }
  dismissIncident(id: string): boolean {
    return this.run("UPDATE incidents SET status = 'dismissed' WHERE id = ? AND status = 'open'", id) > 0
  }
  /** Mutes a signature for one session and closes its open incidents. */
  muteSignature(sessionId: string, signature: string): number {
    return this.tx(() => {
      this.run('INSERT OR IGNORE INTO incident_mutes (session_id, signature, created_at) VALUES (?, ?, ?)', sessionId, signature, this.now())
      return this.run("UPDATE incidents SET status = 'dismissed', muted = 1 WHERE session_id = ? AND signature = ? AND status = 'open'", sessionId, signature)
    })
  }
  mutes(taskId: string): { sessionId: string; signature: string }[] {
    return this.all(
      `SELECT m.session_id, m.signature FROM incident_mutes m JOIN sessions s ON s.id = m.session_id WHERE s.task_id = ?`,
      taskId,
    ).map((r) => ({ sessionId: String(r.session_id), signature: String(r.signature) }))
  }

  // Detector attempts

  detectorAttempts(taskId: string): StoredAttempt[] {
    return this.all('SELECT * FROM detector_attempts WHERE task_id = ? ORDER BY at, rowid', taskId).map((r) => ({
      eventId: String(r.event_id),
      sessionId: String(r.session_id),
      operation: String(r.operation),
      signature: String(r.signature),
      error: String(r.error),
      digest: String(r.digest),
      at: String(r.at),
      paths: JSON.parse(String(r.paths)) as string[],
    }))
  }
  /** Replaces one session's attempts with the detector's next state. */
  replaceAttempts(taskId: string, sessionId: string, attempts: StoredAttempt[]) {
    this.tx(() => {
      this.run('DELETE FROM detector_attempts WHERE session_id = ?', sessionId)
      for (const a of attempts) {
        this.run(
          `INSERT INTO detector_attempts (session_id, task_id, event_id, operation, signature, error, digest, at, paths)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          sessionId, taskId, a.eventId, a.operation, a.signature, a.error, a.digest, a.at, JSON.stringify(a.paths),
        )
      }
    })
  }

  // Checkpoints (F04)

  insertCheckpoint(meta: CheckpointMeta, payload: CheckpointPayload) {
    this.run(
      `INSERT INTO checkpoints (id, task_id, seq, trigger, digest, parent_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      meta.id, meta.taskId, meta.seq, meta.trigger, meta.digest, meta.parentId, JSON.stringify(payload), meta.createdAt,
    )
  }
  hasCheckpoint(id: string): boolean {
    return !!this.get('SELECT 1 FROM checkpoints WHERE id = ?', id)
  }
  checkpoints(taskId: string): CheckpointMeta[] {
    return this.all('SELECT id, task_id, seq, trigger, digest, parent_id, created_at FROM checkpoints WHERE task_id = ? ORDER BY seq DESC', taskId)
      .map(toCheckpointMeta)
  }
  checkpointRow(id: string): { meta: CheckpointMeta; payload: CheckpointPayload } | undefined {
    const row = this.get('SELECT * FROM checkpoints WHERE id = ?', id)
    if (!row) return undefined
    return { meta: toCheckpointMeta(row), payload: JSON.parse(String(row.payload)) as CheckpointPayload }
  }
  latestCheckpoint(taskId: string): { meta: CheckpointMeta; payload: CheckpointPayload } | undefined {
    const row = this.get('SELECT * FROM checkpoints WHERE task_id = ? ORDER BY seq DESC LIMIT 1', taskId)
    if (!row) return undefined
    return { meta: toCheckpointMeta(row), payload: JSON.parse(String(row.payload)) as CheckpointPayload }
  }
  maxCheckpointSeq(taskId: string): number {
    return Number(this.get('SELECT COALESCE(MAX(seq), 0) AS seq FROM checkpoints WHERE task_id = ?', taskId)!.seq)
  }

  // Handoffs (F05)

  insertHandoff(h: Omit<HandoffMeta, 'boundSessionId' | 'deliveredAt'>) {
    this.run(
      `INSERT INTO handoffs (id, task_id, to_agent, checkpoint_seq, checkpoint_digest, bundle_digest, status, drift, brief, created_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      h.id, h.taskId, h.to, h.checkpointSeq, h.checkpointDigest, h.bundleDigest, h.status, h.drift ? 1 : 0, h.brief, h.createdAt, h.consumedAt,
    )
  }
  handoffs(taskId: string): HandoffMeta[] {
    return this.all('SELECT * FROM handoffs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC', taskId).map(toHandoff)
  }
  handoff(id: string): HandoffMeta | undefined {
    const row = this.get('SELECT * FROM handoffs WHERE id = ?', id)
    return row && toHandoff(row)
  }
  /**
   * A reviewed brief waiting for the next session of the target agent on this task. A brief
   * already bound to a live session is not offered again until that session is archived or idle.
   */
  pendingHandoff(taskId: string, agent: string): { id: string; seq: number } | undefined {
    const idleBefore = new Date(Date.parse(this.now()) - HANDOFF_REBIND_IDLE_MS).toISOString()
    const row = this.get(
      `SELECT h.id, h.checkpoint_seq FROM handoffs h
       LEFT JOIN sessions s ON s.id = h.consumed_by_session
       WHERE h.task_id = ? AND h.to_agent = ? AND h.status = 'reviewed' AND h.consumed_at IS NULL
         AND (h.consumed_by_session IS NULL OR s.id IS NULL OR s.archived_at IS NOT NULL OR s.last_seen < ?)
       ORDER BY h.created_at DESC, h.rowid DESC LIMIT 1`,
      taskId, agent, idleBefore,
    )
    return row && { id: String(row.id), seq: Number(row.checkpoint_seq) }
  }
  /** Binds a reviewed brief to a session without marking it delivered yet. */
  bindHandoff(id: string, sessionId: string) {
    this.run('UPDATE handoffs SET consumed_by_session = ? WHERE id = ?', sessionId, id)
  }
  consumeHandoff(id: string, sessionId: string) {
    this.run("UPDATE handoffs SET status = 'consumed', consumed_at = ?, consumed_by_session = ? WHERE id = ?", this.now(), sessionId, id)
  }
  /** Records that the host-shaped startup context for this brief was handed to the bridge. */
  markHandoffDelivered(id: string) {
    this.run('UPDATE handoffs SET delivered_at = ? WHERE id = ?', this.now(), id)
  }
  /** The latest handoff bound to a session, for startup delivery and compact redelivery. */
  boundHandoffForSession(sessionId: string): HandoffMeta | undefined {
    const row = this.get('SELECT * FROM handoffs WHERE consumed_by_session = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', sessionId)
    return row && toHandoff(row)
  }

  // Suggestions (F03)

  insertSuggestion(s: SuggestionRecord) {
    this.run(
      'INSERT INTO suggestions (id, task_id, incident_id, source, input_digest, payload, status, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      s.id, s.taskId, s.incidentId, s.source, s.inputDigest, JSON.stringify(s.payload), s.status, s.note, s.createdAt,
    )
  }
  suggestion(id: string): SuggestionRecord | undefined {
    const row = this.get('SELECT * FROM suggestions WHERE id = ?', id)
    return row && toSuggestion(row)
  }
  suggestions(incidentId: string): SuggestionRecord[] {
    return this.all('SELECT * FROM suggestions WHERE incident_id = ? ORDER BY created_at DESC, rowid DESC', incidentId).map(toSuggestion)
  }
  cachedSuggestion(incidentId: string, digest: string): SuggestionRecord | undefined {
    const row = this.get("SELECT * FROM suggestions WHERE incident_id = ? AND input_digest = ? AND status = 'ready' ORDER BY created_at DESC LIMIT 1", incidentId, digest)
    return row && toSuggestion(row)
  }
  setSuggestionStatus(id: string, status: SuggestionRecord['status']) {
    this.run('UPDATE suggestions SET status = ? WHERE id = ?', status, id)
  }
  recordModelCall(taskId: string) {
    this.run('INSERT INTO model_calls (task_id, at) VALUES (?, ?)', taskId, this.now())
  }
  countModelCalls(taskId: string): number {
    return Number(this.get('SELECT COUNT(*) AS n FROM model_calls WHERE task_id = ?', taskId)!.n)
  }

  // Interventions (F08)

  insertIntervention(i: Intervention) {
    this.run(
      `INSERT INTO interventions (id, task_id, incident_id, session_id, suggestion_id, state, policy_version, idempotency_key,
         created_at, updated_at, expires_at, delivered_at, verification_id, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      i.id, i.taskId, i.incidentId, i.sessionId, i.suggestionId, i.state, i.policyVersion, i.idempotencyKey,
      i.createdAt, i.updatedAt, i.expiresAt, i.deliveredAt, i.verificationId, i.note,
    )
  }
  updateIntervention(i: Intervention) {
    this.run(
      'UPDATE interventions SET state = ?, suggestion_id = ?, updated_at = ?, expires_at = ?, delivered_at = ?, verification_id = ?, note = ? WHERE id = ?',
      i.state, i.suggestionId, i.updatedAt, i.expiresAt, i.deliveredAt, i.verificationId, i.note, i.id,
    )
  }
  intervention(id: string): Intervention | undefined {
    const row = this.get('SELECT * FROM interventions WHERE id = ?', id)
    return row && toIntervention(row)
  }
  interventions(taskId: string): Intervention[] {
    return this.all('SELECT * FROM interventions WHERE task_id = ? ORDER BY created_at DESC, rowid DESC', taskId).map(toIntervention)
  }
  /** The single intervention allowed to be active in a workspace at a time. */
  activeIntervention(taskId: string): Intervention | undefined {
    const row = this.get(
      `SELECT * FROM interventions WHERE task_id = ? AND state IN ('checkpointed', 'suggesting', 'ready', 'issued', 'observing', 'verifying')
       ORDER BY created_at DESC LIMIT 1`,
      taskId,
    )
    return row && toIntervention(row)
  }
  /** Budget counter: every intervention that was ever delivered (or is queued to be). */
  countIssuedInterventions(taskId: string): number {
    return Number(
      this.get("SELECT COUNT(*) AS n FROM interventions WHERE task_id = ? AND state NOT IN ('cancelled', 'expired')", taskId)!.n,
    )
  }
  countIncidentInterventions(incidentId: string): number {
    return Number(
      this.get("SELECT COUNT(*) AS n FROM interventions WHERE incident_id = ? AND state NOT IN ('cancelled', 'expired')", incidentId)!.n,
    )
  }
  /** Atomically moves an intervention from one state to another. Returns false when someone else already did. */
  transitionIntervention(id: string, from: Intervention['state'], to: Intervention['state'], extra: Partial<Pick<Intervention, 'deliveredAt' | 'expiresAt' | 'note'>> = {}): boolean {
    const current = this.intervention(id)
    if (!current || current.state !== from) return false
    const changes = this.run(
      'UPDATE interventions SET state = ?, updated_at = ?, delivered_at = COALESCE(?, delivered_at), expires_at = COALESCE(?, expires_at), note = COALESCE(?, note) WHERE id = ? AND state = ?',
      to, this.now(), extra.deliveredAt ?? null, extra.expiresAt ?? null, extra.note ?? null, id, from,
    )
    return changes === 1
  }
  /** READY interventions waiting for the next eligible Stop event of a session. */
  readyInterventionForSession(sessionId: string): Intervention | undefined {
    const row = this.get("SELECT * FROM interventions WHERE session_id = ? AND state = 'ready' ORDER BY created_at DESC LIMIT 1", sessionId)
    return row && toIntervention(row)
  }

  // Verifications (F06/F07)

  insertVerification(r: VerificationReport) {
    this.run(
      `INSERT INTO verifications (id, task_id, objective, state, verdict, vectors, cases, suite, snapshots, test_source, limitations, next_action, error, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      r.id, r.taskId, r.objective, r.state, r.verdict, JSON.stringify(r.vectors), JSON.stringify(r.criteria), JSON.stringify(r.suite),
      JSON.stringify(r.snapshots), r.testSource, JSON.stringify(r.limitations), r.nextAction, r.error, r.createdAt, r.finishedAt,
    )
  }
  updateVerification(r: VerificationReport) {
    this.run(
      'UPDATE verifications SET state = ?, verdict = ?, cases = ?, suite = ?, snapshots = ?, limitations = ?, next_action = ?, error = ?, finished_at = ? WHERE id = ?',
      r.state, r.verdict, JSON.stringify(r.criteria), JSON.stringify(r.suite), JSON.stringify(r.snapshots), JSON.stringify(r.limitations),
      r.nextAction, r.error, r.finishedAt, r.id,
    )
  }
  verification(id: string): VerificationReport | undefined {
    const row = this.get('SELECT * FROM verifications WHERE id = ?', id)
    return row && toVerification(row)
  }
  verifications(taskId: string): VerificationReport[] {
    return this.all('SELECT * FROM verifications WHERE task_id = ? ORDER BY created_at DESC, rowid DESC', taskId).map(toVerification)
  }

  // Browser sessions and retention

  addBrowserSession(tokenHash: string, expiresAt: string) {
    this.run('INSERT INTO browser_sessions VALUES (?, ?)', tokenHash, expiresAt)
  }
  hasBrowserSession(tokenHash: string): boolean {
    return !!this.get('SELECT 1 FROM browser_sessions WHERE token_hash = ? AND expires_at > ?', tokenHash, this.now())
  }
  deleteBrowserSession(tokenHash: string) {
    this.run('DELETE FROM browser_sessions WHERE token_hash = ?', tokenHash)
  }
  /** Sign-in is bound to one daemon boot: a restarted daemon requires a fresh sign-in code. */
  clearBrowserSessions() {
    this.run('DELETE FROM browser_sessions')
  }
  prune(before: string): number {
    return this.tx(() => {
      this.run('DELETE FROM browser_sessions WHERE expires_at <= ?', this.now())
      this.run('DELETE FROM pending_sessions WHERE last_seen < ?', before)
      return this.run('DELETE FROM events WHERE received_at < ?', before)
    })
  }
}

const toEvent = (r: Row) => JSON.parse(String(r.body)) as EventV1
const toIncident = (r: Row): Incident => ({
  id: String(r.id),
  taskId: String(r.task_id),
  sessionId: String(r.session_id),
  signature: String(r.signature),
  operation: String(r.operation),
  error: String(r.error),
  digest: String(r.digest),
  paths: JSON.parse(String(r.paths)) as string[],
  confidence: r.confidence === 'low' ? 'low' : 'high',
  firstEventId: String(r.first_event_id),
  lastEventId: String(r.last_event_id),
  firstAt: String(r.first_at),
  lastAt: String(r.last_at),
  count: Number(r.count),
  status: r.status as Incident['status'],
  muted: r.muted === 1,
  evidenceIds: JSON.parse(String(r.evidence_ids)) as string[],
  why: String(r.why),
  createdAt: String(r.created_at),
})
const toCheckpointMeta = (r: Row): CheckpointMeta => ({
  id: String(r.id),
  taskId: String(r.task_id),
  seq: Number(r.seq),
  trigger: r.trigger as CheckpointMeta['trigger'],
  digest: String(r.digest),
  parentId: r.parent_id === null || r.parent_id === undefined ? null : String(r.parent_id),
  createdAt: String(r.created_at),
})
const toHandoff = (r: Row): HandoffMeta => ({
  id: String(r.id),
  taskId: String(r.task_id),
  to: r.to_agent as HandoffMeta['to'],
  checkpointSeq: Number(r.checkpoint_seq),
  checkpointDigest: String(r.checkpoint_digest),
  bundleDigest: String(r.bundle_digest),
  status: r.status as HandoffMeta['status'],
  drift: r.drift === 1,
  brief: String(r.brief),
  createdAt: String(r.created_at),
  consumedAt: r.consumed_at === null || r.consumed_at === undefined ? null : String(r.consumed_at),
  boundSessionId: r.consumed_by_session === null || r.consumed_by_session === undefined ? null : String(r.consumed_by_session),
  deliveredAt: r.delivered_at === null || r.delivered_at === undefined ? null : String(r.delivered_at),
})
const toWorkspace = (r: Row): Workspace => ({
  id: String(r.id), root: String(r.root), name: String(r.name), repoId: String(r.repo_id), createdAt: String(r.created_at),
})
const toTask = (r: Row): Task => ({
  id: String(r.id),
  workspaceId: String(r.workspace_id),
  objective: String(r.objective),
  criteria: JSON.parse(String(r.criteria)) as Task['criteria'],
  criteriaRevision: Number(r.criteria_revision),
  baseSha: String(r.base_sha),
  branch: r.branch === null ? null : String(r.branch),
  scope: JSON.parse(String(r.scope)) as string[],
  mode: r.mode === 'automatic' ? 'automatic' : 'assisted',
  policyVersion: Number(r.policy_version ?? 0),
  replay: r.replay === 1,
  status: r.status as Task['status'],
  createdAt: String(r.created_at),
  lastSeq: Number(r.last_seq),
})
const toPending = (r: Row): PendingSession => ({
  id: String(r.id),
  workspaceId: String(r.workspace_id),
  agent: r.agent as HostAgent,
  hostSessionId: String(r.host_session_id),
  firstSeen: String(r.first_seen),
  lastSeen: String(r.last_seen),
  skipped: Number(r.skipped),
})
const toSuggestion = (r: Row): SuggestionRecord => ({
  id: String(r.id),
  taskId: String(r.task_id),
  incidentId: String(r.incident_id),
  source: r.source as SuggestionRecord['source'],
  inputDigest: String(r.input_digest),
  payload: JSON.parse(String(r.payload)) as SuggestionRecord['payload'],
  status: r.status as SuggestionRecord['status'],
  note: r.note === null || r.note === undefined ? null : String(r.note),
  createdAt: String(r.created_at),
})
const toIntervention = (r: Row): Intervention => ({
  id: String(r.id),
  taskId: String(r.task_id),
  incidentId: String(r.incident_id),
  sessionId: String(r.session_id),
  suggestionId: r.suggestion_id === null || r.suggestion_id === undefined ? null : String(r.suggestion_id),
  state: r.state as Intervention['state'],
  policyVersion: Number(r.policy_version),
  idempotencyKey: String(r.idempotency_key),
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
  expiresAt: r.expires_at === null || r.expires_at === undefined ? null : String(r.expires_at),
  deliveredAt: r.delivered_at === null || r.delivered_at === undefined ? null : String(r.delivered_at),
  verificationId: r.verification_id === null || r.verification_id === undefined ? null : String(r.verification_id),
  note: r.note === null || r.note === undefined ? null : String(r.note),
})
const toVerification = (r: Row): VerificationReport => ({
  id: String(r.id),
  taskId: String(r.task_id),
  state: r.state as VerificationReport['state'],
  verdict: r.verdict === null || r.verdict === undefined ? null : (r.verdict as VerificationReport['verdict']),
  objective: String(r.objective),
  criteria: JSON.parse(String(r.cases)) as VerificationReport['criteria'],
  suite: JSON.parse(String(r.suite)) as VerificationReport['suite'],
  snapshots: JSON.parse(String(r.snapshots)) as VerificationReport['snapshots'],
  vectors: JSON.parse(String(r.vectors)) as VerificationReport['vectors'],
  testSource: String(r.test_source),
  limitations: JSON.parse(String(r.limitations)) as string[],
  nextAction: String(r.next_action),
  stale: false,
  staleReason: null,
  error: r.error === null || r.error === undefined ? null : String(r.error),
  createdAt: String(r.created_at),
  finishedAt: r.finished_at === null || r.finished_at === undefined ? null : String(r.finished_at),
})
