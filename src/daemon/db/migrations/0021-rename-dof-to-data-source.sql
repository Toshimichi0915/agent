CREATE TABLE data_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('slack','discord','github','push','workspace_logs')),
  owner_workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  integration_id TEXT REFERENCES integrations(id) ON DELETE RESTRICT,
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  integrity TEXT NOT NULL CHECK (integrity IN ('CLEAN', 'TAINTED')),
  source_config TEXT NOT NULL DEFAULT '{}',
  ingest_token_hash TEXT,
  cursor TEXT,
  last_sync TEXT,
  created TEXT NOT NULL,
  CHECK ((kind = 'workspace_logs') = (owner_workspace_id IS NOT NULL)),
  CHECK ((kind IN ('slack', 'discord', 'github')) = (integration_id IS NOT NULL)),
  CHECK ((kind = 'push') = (ingest_token_hash IS NOT NULL))
);
INSERT INTO data_sources (
  id, name, kind, owner_workspace_id, integration_id, confidentiality, integrity,
  source_config, ingest_token_hash, cursor, last_sync, created
)
SELECT
  id, name, kind, owner_workspace_id, integration_id, confidentiality, integrity,
  source_config, ingest_token_hash, cursor, last_sync, created
FROM dofs;
DROP TABLE dofs;
CREATE UNIQUE INDEX data_sources_workspace_logs_unique ON data_sources(owner_workspace_id) WHERE owner_workspace_id IS NOT NULL;

DROP TRIGGER dof_documents_ai;
DROP TRIGGER dof_documents_ad;
DROP TRIGGER dof_documents_au;
DROP TABLE dof_search_fts;

CREATE TABLE data_source_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  data_source_id TEXT NOT NULL REFERENCES data_sources(id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  ts TEXT NOT NULL DEFAULT '',
  integrity TEXT NOT NULL CHECK (integrity IN ('CLEAN', 'TAINTED')),
  body TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  updated TEXT NOT NULL,
  UNIQUE(data_source_id, doc_id)
);
INSERT INTO data_source_documents (id, data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated)
SELECT id, dof_id, doc_id, title, author, ts, integrity, body, metadata, updated FROM dof_documents;
UPDATE sqlite_sequence
SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'dof_documents'), 0))
WHERE name = 'data_source_documents';
INSERT INTO sqlite_sequence (name, seq)
SELECT 'data_source_documents', seq FROM sqlite_sequence
WHERE name = 'dof_documents' AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'data_source_documents');
DROP TABLE dof_documents;
CREATE INDEX data_source_documents_cursor ON data_source_documents(data_source_id, updated, id);

CREATE VIRTUAL TABLE data_source_search_fts USING fts5(title, author, body, content='data_source_documents', content_rowid='id', tokenize='trigram');
INSERT INTO data_source_search_fts(data_source_search_fts) VALUES('rebuild');
CREATE TRIGGER data_source_documents_ai AFTER INSERT ON data_source_documents BEGIN
  INSERT INTO data_source_search_fts(rowid, title, author, body) VALUES (new.id, new.title, new.author, new.body);
END;
CREATE TRIGGER data_source_documents_ad AFTER DELETE ON data_source_documents BEGIN
  INSERT INTO data_source_search_fts(data_source_search_fts, rowid, title, author, body) VALUES ('delete', old.id, old.title, old.author, old.body);
END;
CREATE TRIGGER data_source_documents_au AFTER UPDATE OF title, author, body ON data_source_documents BEGIN
  INSERT INTO data_source_search_fts(data_source_search_fts, rowid, title, author, body) VALUES ('delete', old.id, old.title, old.author, old.body);
  INSERT INTO data_source_search_fts(rowid, title, author, body) VALUES (new.id, new.title, new.author, new.body);
END;

CREATE TABLE data_source_attachments (
  id TEXT PRIMARY KEY,
  data_source_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  blob_path TEXT NOT NULL,
  created TEXT NOT NULL,
  FOREIGN KEY (data_source_id, doc_id) REFERENCES data_source_documents(data_source_id, doc_id) ON DELETE CASCADE
);
INSERT INTO data_source_attachments (id, data_source_id, doc_id, filename, mime_type, size_bytes, sha256, blob_path, created)
SELECT id, dof_id, doc_id, filename, mime_type, size_bytes, sha256, blob_path, created FROM dof_attachments;
DROP TABLE dof_attachments;

CREATE TABLE resource_acls_new (
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('data_source', 'trigger_channel', 'credential', 'mcp_server')),
  resource_id TEXT NOT NULL,
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('user', 'group')),
  principal_id TEXT NOT NULL,
  PRIMARY KEY (resource_kind, resource_id, principal_kind, principal_id)
);
INSERT INTO resource_acls_new (resource_kind, resource_id, principal_kind, principal_id)
SELECT CASE resource_kind WHEN 'dof' THEN 'data_source' ELSE resource_kind END, resource_id, principal_kind, principal_id FROM resource_acls;
DROP TABLE resource_acls;
ALTER TABLE resource_acls_new RENAME TO resource_acls;

CREATE TABLE workspace_resources_new (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('data_source', 'credential', 'mcp_server')),
  resource_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, resource_kind, resource_id)
);
INSERT INTO workspace_resources_new (workspace_id, resource_kind, resource_id)
SELECT workspace_id, CASE resource_kind WHEN 'dof' THEN 'data_source' ELSE resource_kind END, resource_id FROM workspace_resources;
DROP TABLE workspace_resources;
ALTER TABLE workspace_resources_new RENAME TO workspace_resources;

CREATE TABLE schedules_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (length(trim(name, char(9, 10, 13, 32))) > 0),
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution', 'script')),
  prompt TEXT CHECK (prompt IS NULL OR length(CAST(prompt AS BLOB)) <= 32768),
  credential_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(credential_ids) AND json_type(credential_ids) = 'array'),
  mcp_server_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mcp_server_ids) AND json_type(mcp_server_ids) = 'array'),
  check_kind TEXT NOT NULL DEFAULT 'none' CHECK (check_kind IN ('none', 'command', 'http', 'web_site', 'data_source')),
  check_command TEXT CHECK (check_command IS NULL OR (length(trim(check_command, char(9, 10, 13, 32))) > 0 AND length(CAST(check_command AS BLOB)) <= 4096 AND instr(check_command, char(0)) = 0)),
  check_cwd TEXT NOT NULL DEFAULT '.' CHECK (
    length(trim(check_cwd, char(9, 10, 13, 32))) > 0
    AND substr(check_cwd, 1, 1) != '/'
    AND check_cwd != '..'
    AND check_cwd NOT GLOB '../*'
    AND check_cwd NOT GLOB '*/..'
    AND check_cwd NOT GLOB '*/../*'
    AND instr(check_cwd, char(92)) = 0
    AND instr(check_cwd, char(0)) = 0
  ),
  check_timeout_s INTEGER NOT NULL DEFAULT 30 CHECK (check_timeout_s BETWEEN 5 AND 300),
  check_credential_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(check_credential_ids) AND json_type(check_credential_ids) = 'array'),
  check_config TEXT CHECK (check_config IS NULL OR (json_valid(check_config) AND json_type(check_config) = 'object' AND length(CAST(check_config AS BLOB)) <= 4096)),
  check_web_site_id TEXT REFERENCES workspace_web_sites(id) ON DELETE SET NULL,
  check_data_source_id TEXT REFERENCES data_sources(id) ON DELETE SET NULL,
  check_cursor TEXT,
  trigger_after_failures INTEGER NOT NULL DEFAULT 1 CHECK (trigger_after_failures >= 1),
  cooldown_min INTEGER NOT NULL DEFAULT 15 CHECK (cooldown_min >= 0),
  retrigger_policy TEXT NOT NULL DEFAULT 'cooldown' CHECK (retrigger_policy IN ('cooldown', 'on_transition')),
  max_triggers_per_day INTEGER NOT NULL DEFAULT 20 CHECK (max_triggers_per_day > 0),
  rrule TEXT NOT NULL,
  dtstart TEXT NOT NULL,
  tzid TEXT NOT NULL,
  max_runtime_min INTEGER NOT NULL DEFAULT 30 CHECK (max_runtime_min > 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  active_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  next_fire_at TEXT NOT NULL,
  last_fire_at TEXT,
  last_skip_at TEXT,
  last_skip_reason TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  consecutive_check_errors INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_check_errors >= 0),
  triggered_since_ok INTEGER NOT NULL DEFAULT 0 CHECK (triggered_since_ok IN (0, 1)),
  last_check_at TEXT,
  last_check_status TEXT CHECK (last_check_status IS NULL OR last_check_status IN (
    'ok', 'failed', 'triggered',
    'suppressed_threshold', 'suppressed_overlap', 'suppressed_transition', 'suppressed_cooldown',
    'suppressed_daily_cap', 'suppressed_paused', 'suppressed_budget', 'suppressed_config_invalid',
    'skipped_vm_busy', 'skipped_quota', 'skipped_disk_low', 'check_error'
  )),
  last_trigger_at TEXT,
  triggers_today_day TEXT,
  triggers_today_count INTEGER NOT NULL DEFAULT 0 CHECK (triggers_today_count >= 0),
  last_error TEXT,
  created TEXT NOT NULL,
  UNIQUE(workspace_id, name),
  CHECK (mode = 'script' OR (prompt IS NOT NULL AND length(trim(prompt, char(9, 10, 13, 32))) > 0)),
  CHECK (mode != 'script' OR (check_kind != 'none' AND (prompt IS NULL OR length(trim(prompt, char(9, 10, 13, 32))) = 0))),
  CHECK (mode != 'plan' OR (json_array_length(credential_ids) = 0 AND json_array_length(mcp_server_ids) = 0)),
  CHECK (mode != 'script' OR (json_array_length(credential_ids) = 0 AND json_array_length(mcp_server_ids) = 0)),
  CHECK ((check_kind = 'command') = (check_command IS NOT NULL)),
  CHECK (check_kind = 'command' OR json_array_length(check_credential_ids) = 0),
  CHECK ((check_kind IN ('http', 'web_site', 'data_source')) = (check_config IS NOT NULL)),
  CHECK (check_kind = 'web_site' OR check_web_site_id IS NULL),
  CHECK (check_kind = 'data_source' OR check_data_source_id IS NULL),
  CHECK (check_kind = 'data_source' OR check_cursor IS NULL),
  CHECK (check_kind != 'data_source' OR (retrigger_policy = 'cooldown' AND trigger_after_failures = 1))
);
INSERT INTO schedules_new (
  id, workspace_id, created_by_user_id, name, mode, prompt, credential_ids, mcp_server_ids,
  check_kind, check_command, check_cwd, check_timeout_s, check_credential_ids, check_config,
  check_web_site_id, check_data_source_id, check_cursor, trigger_after_failures, cooldown_min,
  retrigger_policy, max_triggers_per_day, rrule, dtstart, tzid, max_runtime_min, enabled, revision,
  active_session_id, next_fire_at, last_fire_at, last_skip_at, last_skip_reason,
  consecutive_failures, consecutive_check_errors, triggered_since_ok, last_check_at,
  last_check_status, last_trigger_at, triggers_today_day, triggers_today_count, last_error, created
)
SELECT
  id, workspace_id, created_by_user_id, name, mode, prompt, credential_ids, mcp_server_ids,
  CASE check_kind WHEN 'dof' THEN 'data_source' ELSE check_kind END, check_command, check_cwd,
  check_timeout_s, check_credential_ids, check_config, check_web_site_id, check_dof_id,
  check_cursor, trigger_after_failures, cooldown_min, retrigger_policy, max_triggers_per_day,
  rrule, dtstart, tzid, max_runtime_min, enabled, revision, active_session_id, next_fire_at,
  last_fire_at, last_skip_at, last_skip_reason, consecutive_failures, consecutive_check_errors,
  triggered_since_ok, last_check_at, last_check_status, last_trigger_at, triggers_today_day,
  triggers_today_count, last_error, created
FROM schedules;
DROP TABLE schedules;
ALTER TABLE schedules_new RENAME TO schedules;

CREATE TABLE schedule_check_runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  check_kind TEXT NOT NULL CHECK (check_kind IN ('command', 'http', 'web_site', 'data_source')),
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution', 'script')),
  status TEXT NOT NULL CHECK (status IN (
    'ok', 'failed', 'triggered',
    'suppressed_threshold', 'suppressed_overlap', 'suppressed_transition', 'suppressed_cooldown',
    'suppressed_daily_cap', 'suppressed_paused', 'suppressed_budget', 'suppressed_config_invalid',
    'skipped_vm_busy', 'skipped_quota', 'skipped_disk_low', 'check_error'
  )),
  repeat_count INTEGER NOT NULL DEFAULT 1 CHECK (repeat_count >= 1),
  last_seen_at TEXT NOT NULL,
  exit_code INTEGER,
  signal TEXT,
  error TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  manual INTEGER NOT NULL DEFAULT 0 CHECK (manual IN (0, 1)),
  dry_run INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0, 1)),
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  output TEXT NOT NULL DEFAULT '',
  triggered_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created TEXT NOT NULL
);
INSERT INTO schedule_check_runs_new (
  id, schedule_id, workspace_id, check_kind, mode, status, repeat_count, last_seen_at,
  exit_code, signal, error, duration_ms, manual, dry_run, confidentiality, output,
  triggered_session_id, created
)
SELECT
  id, schedule_id, workspace_id, CASE check_kind WHEN 'dof' THEN 'data_source' ELSE check_kind END,
  mode, status, repeat_count, last_seen_at, exit_code, signal, error, duration_ms, manual, dry_run,
  confidentiality, output, triggered_session_id, created
FROM schedule_check_runs;
UPDATE sqlite_sequence
SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'schedule_check_runs'), 0))
WHERE name = 'schedule_check_runs_new';
INSERT INTO sqlite_sequence (name, seq)
SELECT 'schedule_check_runs_new', seq FROM sqlite_sequence
WHERE name = 'schedule_check_runs' AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'schedule_check_runs_new');
DROP TABLE schedule_check_runs;
ALTER TABLE schedule_check_runs_new RENAME TO schedule_check_runs;
CREATE INDEX schedule_check_runs_sched ON schedule_check_runs(schedule_id, id DESC);

CREATE TABLE session_accesses_new (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('data_source', 'web', 'web_logs', 'trigger_channel', 'rollback', 'upload', 'browser', 'mcp', 'schedule_check', 'schedule_logs')),
  source_ref TEXT NOT NULL,
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  integrity TEXT NOT NULL CHECK (integrity IN ('CLEAN', 'TAINTED')),
  pi_flagged INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT NOT NULL,
  PRIMARY KEY (session_id, source_kind, source_ref)
);
INSERT INTO session_accesses_new (session_id, source_kind, source_ref, confidentiality, integrity, pi_flagged, first_seen)
SELECT session_id, CASE source_kind WHEN 'dof' THEN 'data_source' ELSE source_kind END, source_ref, confidentiality, integrity, pi_flagged, first_seen FROM session_accesses;
DROP TABLE session_accesses;
ALTER TABLE session_accesses_new RENAME TO session_accesses;

UPDATE approvals
SET payload = json_set(payload, '$.schedule.checkKind', 'data_source')
WHERE kind = 'schedule_register' AND json_valid(payload) AND json_extract(payload, '$.schedule.checkKind') = 'dof';

UPDATE approvals
SET payload = json_remove(
  json_set(payload, '$.schedule.checkDataSourceId', json_extract(payload, '$.schedule.checkDofId')),
  '$.schedule.checkDofId'
)
WHERE kind = 'schedule_register' AND json_valid(payload) AND json_type(payload, '$.schedule.checkDofId') IS NOT NULL;

UPDATE session_events
SET payload = json_set(
  payload,
  '$.name',
  CASE json_extract(payload, '$.name')
    WHEN 'dof_list' THEN 'data_source_list'
    WHEN 'dof_search' THEN 'data_source_search'
    WHEN 'dof_read' THEN 'data_source_read'
    WHEN 'dof_read_attachment' THEN 'data_source_read_attachment'
  END
)
WHERE kind IN ('tool_call', 'tool_result')
  AND json_valid(payload)
  AND json_extract(payload, '$.name') IN ('dof_list', 'dof_search', 'dof_read', 'dof_read_attachment');

UPDATE session_events
SET payload = json_remove(
  json_set(payload, '$.args.data_source_id', json_extract(payload, '$.args.dof_id')),
  '$.args.dof_id'
)
WHERE kind = 'tool_call'
  AND json_valid(payload)
  AND json_extract(payload, '$.name') IN ('data_source_search', 'data_source_read', 'data_source_read_attachment')
  AND json_type(payload, '$.args.dof_id') IS NOT NULL;

UPDATE session_events
SET payload = json_set(payload, '$.args.check_kind', 'data_source')
WHERE kind = 'tool_call'
  AND json_valid(payload)
  AND json_extract(payload, '$.name') = 'request_schedule'
  AND json_extract(payload, '$.args.check_kind') = 'dof';

UPDATE session_events
SET payload = json_remove(
  json_set(payload, '$.args.check_data_source', json_extract(payload, '$.args.check_dof')),
  '$.args.check_dof'
)
WHERE kind = 'tool_call'
  AND json_valid(payload)
  AND json_extract(payload, '$.name') = 'request_schedule'
  AND json_type(payload, '$.args.check_dof') IS NOT NULL;

UPDATE session_events
SET payload = json_set(payload, '$.check.checkKind', 'data_source')
WHERE kind = 'system_notice'
  AND json_valid(payload)
  AND json_extract(payload, '$.subtype') = 'schedule_check_output'
  AND json_extract(payload, '$.check.checkKind') = 'dof';

UPDATE subagent_events
SET payload = json_set(
  payload,
  '$.name',
  CASE json_extract(payload, '$.name')
    WHEN 'dof_list' THEN 'data_source_list'
    WHEN 'dof_search' THEN 'data_source_search'
    WHEN 'dof_read' THEN 'data_source_read'
    WHEN 'dof_read_attachment' THEN 'data_source_read_attachment'
  END
)
WHERE kind IN ('tool_call', 'tool_result')
  AND json_valid(payload)
  AND json_extract(payload, '$.name') IN ('dof_list', 'dof_search', 'dof_read', 'dof_read_attachment');

UPDATE subagent_events
SET payload = json_remove(
  json_set(payload, '$.args.data_source_id', json_extract(payload, '$.args.dof_id')),
  '$.args.dof_id'
)
WHERE kind = 'tool_call'
  AND json_valid(payload)
  AND json_extract(payload, '$.name') IN ('data_source_search', 'data_source_read', 'data_source_read_attachment')
  AND json_type(payload, '$.args.dof_id') IS NOT NULL;
