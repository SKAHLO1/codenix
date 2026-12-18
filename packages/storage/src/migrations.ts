/** Append only. Each entry runs once, in its own transaction, tracked by user_version. */
export const MIGRATIONS = [
  `
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, name TEXT NOT NULL, repo_id TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    objective TEXT NOT NULL, criteria TEXT NOT NULL, criteria_revision INTEGER NOT NULL DEFAULT 1,
    base_sha TEXT NOT NULL, branch TEXT, scope TEXT NOT NULL, mode TEXT NOT NULL,
    replay INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX tasks_by_workspace ON tasks(workspace_id, status);
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    agent TEXT NOT NULL, host_session_id TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
    UNIQUE (task_id, agent, host_session_id)
  ) STRICT;
  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, source_key TEXT NOT NULL, kind TEXT NOT NULL, outcome TEXT,
    received_at TEXT NOT NULL, body TEXT NOT NULL,
    UNIQUE (task_id, seq), UNIQUE (session_id, source_key)
  ) STRICT;
  CREATE INDEX events_by_session ON events(session_id, seq);
  CREATE INDEX events_by_age ON events(received_at);
  CREATE TABLE pending_sessions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    agent TEXT NOT NULL, host_session_id TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
    skipped INTEGER NOT NULL, UNIQUE (workspace_id, agent, host_session_id)
  ) STRICT;
  CREATE TABLE browser_sessions (token_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL) STRICT;
  `,
  // M2: incidents (F02), checkpoints (F04) and handoffs (F05).
  `
  ALTER TABLE sessions ADD COLUMN archived_at TEXT;
  CREATE TABLE incidents (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    signature TEXT NOT NULL, operation TEXT NOT NULL, error TEXT NOT NULL, digest TEXT NOT NULL,
    paths TEXT NOT NULL, confidence TEXT NOT NULL,
    first_event_id TEXT NOT NULL, last_event_id TEXT NOT NULL,
    first_at TEXT NOT NULL, last_at TEXT NOT NULL,
    count INTEGER NOT NULL, status TEXT NOT NULL, muted INTEGER NOT NULL DEFAULT 0,
    evidence_ids TEXT NOT NULL, why TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX incidents_by_task ON incidents(task_id, status);
  CREATE UNIQUE INDEX incidents_open_signature ON incidents(session_id, signature) WHERE status = 'open';
  CREATE TABLE incident_mutes (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    signature TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, signature)
  ) STRICT;
  CREATE TABLE detector_attempts (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    operation TEXT NOT NULL, signature TEXT NOT NULL, error TEXT NOT NULL, digest TEXT NOT NULL,
    at TEXT NOT NULL, paths TEXT NOT NULL,
    PRIMARY KEY (session_id, event_id)
  ) STRICT;
  CREATE INDEX detector_attempts_by_task ON detector_attempts(task_id);
  CREATE TABLE checkpoints (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, trigger TEXT NOT NULL, digest TEXT NOT NULL, parent_id TEXT,
    payload TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE (task_id, seq)
  ) STRICT;
  CREATE TABLE handoffs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    to_agent TEXT NOT NULL, checkpoint_seq INTEGER NOT NULL, checkpoint_digest TEXT NOT NULL,
    bundle_digest TEXT NOT NULL, status TEXT NOT NULL, drift INTEGER NOT NULL,
    brief TEXT NOT NULL, created_at TEXT NOT NULL,
    consumed_at TEXT, consumed_by_session TEXT
  ) STRICT;
  CREATE INDEX handoffs_by_task ON handoffs(task_id, created_at);
  `,
  // M3/M4: suggestions (F03), verification reports (F06/F07) and recovery interventions (F08).
  `
  ALTER TABLE tasks ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE suggestions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    source TEXT NOT NULL, input_digest TEXT NOT NULL,
    payload TEXT NOT NULL, status TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX suggestions_by_incident ON suggestions(incident_id, created_at);
  CREATE TABLE interventions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    suggestion_id TEXT,
    state TEXT NOT NULL, policy_version INTEGER NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    expires_at TEXT, delivered_at TEXT, verification_id TEXT, note TEXT
  ) STRICT;
  CREATE INDEX interventions_by_task ON interventions(task_id, created_at);
  CREATE TABLE verifications (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    objective TEXT NOT NULL,
    state TEXT NOT NULL, verdict TEXT,
    vectors TEXT NOT NULL, cases TEXT NOT NULL,
    suite TEXT NOT NULL, snapshots TEXT NOT NULL,
    test_source TEXT NOT NULL, limitations TEXT NOT NULL, next_action TEXT NOT NULL,
    error TEXT, created_at TEXT NOT NULL, finished_at TEXT
  ) STRICT;
  CREATE INDEX verifications_by_task ON verifications(task_id, created_at);
  CREATE TABLE model_calls (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, at TEXT NOT NULL) STRICT;
  `,
  // 4: startup delivery of a bound handoff brief
  `
  ALTER TABLE handoffs ADD COLUMN delivered_at TEXT;
  `,
]
