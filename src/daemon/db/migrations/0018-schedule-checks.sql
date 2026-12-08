CREATE TABLE schedules_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL, -- Console creator or decided_by_user_id on schedule_register approval
  name TEXT NOT NULL CHECK (length(trim(name, char(9, 10, 13, 32))) > 0),
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution', 'script')),
  prompt TEXT CHECK (prompt IS NULL OR length(CAST(prompt AS BLOB)) <= 32768), -- non-blank for plan/execution; NULL or empty for script
  credential_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(credential_ids) AND json_type(credential_ids) = 'array'),
  mcp_server_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mcp_server_ids) AND json_type(mcp_server_ids) = 'array'),
  check_kind TEXT NOT NULL DEFAULT 'none' CHECK (check_kind IN ('none', 'command', 'http', 'web_site', 'dof')),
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
  check_dof_id TEXT REFERENCES dofs(id) ON DELETE SET NULL,
  check_cursor TEXT,                -- dof checks: JSON {updated, id} of the last document already acted on
  trigger_after_failures INTEGER NOT NULL DEFAULT 1 CHECK (trigger_after_failures >= 1),
  cooldown_min INTEGER NOT NULL DEFAULT 15 CHECK (cooldown_min >= 0),
  retrigger_policy TEXT NOT NULL DEFAULT 'cooldown' CHECK (retrigger_policy IN ('cooldown', 'on_transition')),
  max_triggers_per_day INTEGER NOT NULL DEFAULT 20 CHECK (max_triggers_per_day > 0),
  rrule TEXT NOT NULL,
  dtstart TEXT NOT NULL,
  tzid TEXT NOT NULL,
  max_runtime_min INTEGER NOT NULL DEFAULT 30 CHECK (max_runtime_min > 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1), -- bumped on every edit, switch and revocation; a check's result is only saved if it still matches
  active_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  next_fire_at TEXT NOT NULL,
  last_fire_at TEXT,                -- last session started by this schedule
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
  last_error TEXT,                  -- 'credential_revoked' | 'resource_revoked' when hortus switched the schedule off
  created TEXT NOT NULL,
  UNIQUE(workspace_id, name),
  CHECK (mode = 'script' OR (prompt IS NOT NULL AND length(trim(prompt, char(9, 10, 13, 32))) > 0)),
  CHECK (mode != 'script' OR (check_kind != 'none' AND (prompt IS NULL OR length(trim(prompt, char(9, 10, 13, 32))) = 0))),
  CHECK (mode != 'plan' OR (json_array_length(credential_ids) = 0 AND json_array_length(mcp_server_ids) = 0)),
  CHECK (mode != 'script' OR (json_array_length(credential_ids) = 0 AND json_array_length(mcp_server_ids) = 0)),
  CHECK ((check_kind = 'command') = (check_command IS NOT NULL)),
  CHECK (check_kind = 'command' OR json_array_length(check_credential_ids) = 0),
  CHECK ((check_kind IN ('http', 'web_site', 'dof')) = (check_config IS NOT NULL)),
  CHECK (check_kind = 'web_site' OR check_web_site_id IS NULL),
  CHECK (check_kind = 'dof' OR check_dof_id IS NULL),
  CHECK (check_kind = 'dof' OR check_cursor IS NULL),
  CHECK (check_kind != 'dof' OR (retrigger_policy = 'cooldown' AND trigger_after_failures = 1))
);

INSERT INTO schedules_new (id, workspace_id, created_by_user_id, name, mode, prompt, credential_ids, mcp_server_ids, rrule, dtstart, tzid, max_runtime_min, enabled, active_session_id, next_fire_at, last_fire_at, last_skip_at, last_skip_reason, created)
SELECT id, workspace_id, created_by_user_id, CASE WHEN EXISTS (
    SELECT 1 FROM schedules earlier
    WHERE earlier.workspace_id = schedules.workspace_id AND earlier.name = schedules.name
      AND (earlier.created < schedules.created OR (earlier.created = schedules.created AND earlier.id < schedules.id))
  ) THEN substr(name, 1, 61 - length(id)) || ' (' || id || ')' ELSE name END, mode, prompt, credential_ids, mcp_server_ids, rrule, dtstart, tzid, max_runtime_min, enabled, active_session_id, next_fire_at, last_fire_at, last_skip_at, last_skip_reason, created
FROM schedules;
DROP TABLE schedules;
ALTER TABLE schedules_new RENAME TO schedules;

CREATE TABLE schedule_check_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  check_kind TEXT NOT NULL CHECK (check_kind IN ('command', 'http', 'web_site', 'dof')),
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution', 'script')),
  status TEXT NOT NULL CHECK (status IN (
    'ok', 'failed', 'triggered',
    'suppressed_threshold', 'suppressed_overlap', 'suppressed_transition', 'suppressed_cooldown',
    'suppressed_daily_cap', 'suppressed_paused', 'suppressed_budget', 'suppressed_config_invalid',
    'skipped_vm_busy', 'skipped_quota', 'skipped_disk_low', 'check_error'
  )),
  repeat_count INTEGER NOT NULL DEFAULT 1 CHECK (repeat_count >= 1),
  last_seen_at TEXT NOT NULL,
  exit_code INTEGER,                -- command exit code, HTTP status, or number of new documents
  signal TEXT,
  error TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  manual INTEGER NOT NULL DEFAULT 0 CHECK (manual IN (0, 1)),
  dry_run INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0, 1)),
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  output TEXT NOT NULL DEFAULT '',  -- secret-scrubbed, at most 16 KB
  triggered_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created TEXT NOT NULL
);
CREATE INDEX schedule_check_runs_sched ON schedule_check_runs(schedule_id, id DESC);

CREATE TABLE session_accesses_new (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('dof', 'web', 'web_logs', 'trigger_channel', 'rollback', 'upload', 'browser', 'mcp', 'schedule_check', 'schedule_logs')),
  source_ref TEXT NOT NULL,
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  integrity TEXT NOT NULL CHECK (integrity IN ('CLEAN', 'TAINTED')),
  pi_flagged INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT NOT NULL,
  PRIMARY KEY (session_id, source_kind, source_ref)
);

INSERT INTO session_accesses_new SELECT * FROM session_accesses;
DROP TABLE session_accesses;
ALTER TABLE session_accesses_new RENAME TO session_accesses;

CREATE INDEX dof_documents_cursor ON dof_documents(dof_id, updated, id);
