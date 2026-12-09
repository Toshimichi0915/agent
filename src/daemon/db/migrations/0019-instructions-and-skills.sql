ALTER TABLE users ADD COLUMN custom_instructions TEXT NOT NULL DEFAULT '' CHECK (length(CAST(custom_instructions AS BLOB)) <= 16384 AND instr(custom_instructions, char(0)) = 0);

ALTER TABLE workspaces ADD COLUMN custom_instructions TEXT NOT NULL DEFAULT '' CHECK (length(CAST(custom_instructions AS BLOB)) <= 16384 AND instr(custom_instructions, char(0)) = 0);

CREATE TABLE user_skills (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64 AND name GLOB '[a-z0-9]*' AND name NOT GLOB '*[^a-z0-9._-]*'),
  description TEXT NOT NULL DEFAULT '' CHECK (length(CAST(description AS BLOB)) <= 1024 AND instr(description, char(0)) = 0),
  body_md TEXT NOT NULL CHECK (length(trim(body_md, char(9, 10, 13, 32))) > 0 AND length(CAST(body_md AS BLOB)) <= 32768 AND instr(body_md, char(0)) = 0),
  disable_model_invocation INTEGER NOT NULL DEFAULT 0 CHECK (disable_model_invocation IN (0, 1)),
  user_invocable INTEGER NOT NULL DEFAULT 1 CHECK (user_invocable IN (0, 1)),
  argument_hint TEXT NOT NULL DEFAULT '' CHECK (length(CAST(argument_hint AS BLOB)) <= 256 AND instr(argument_hint, char(0)) = 0),
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  UNIQUE(user_id, name)
);
CREATE INDEX user_skills_user ON user_skills(user_id);

CREATE TABLE sessions_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  initiator_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  current_actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  trigger_channel_id TEXT REFERENCES trigger_channels(id) ON DELETE SET NULL,
  trigger_thread_ref TEXT,
  schedule_id TEXT REFERENCES schedules(id) ON DELETE SET NULL,
  is_scheduled INTEGER NOT NULL DEFAULT 0 CHECK (is_scheduled IN (0, 1)),
  schedule_prompt TEXT,
  entry_mode TEXT NOT NULL CHECK (entry_mode IN ('plan', 'direct_execution')),
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'awaiting_approval', 'classifier_halted', 'waiting', 'done', 'failed', 'aborted')),
  title TEXT NOT NULL,
  workspace_read INTEGER NOT NULL DEFAULT 0,
  approved_plan_md TEXT,
  approved_credential_ids TEXT NOT NULL DEFAULT '[]',
  approved_mcp_server_ids TEXT NOT NULL DEFAULT '[]',
  classifier_consecutive_denies INTEGER NOT NULL DEFAULT 0,
  classifier_total_denies INTEGER NOT NULL DEFAULT 0,
  classifier_deny_cap INTEGER NOT NULL DEFAULT 20,
  scrub_sources TEXT NOT NULL DEFAULT '[]',
  budget_usd REAL NOT NULL DEFAULT 5,
  usage_usd REAL NOT NULL DEFAULT 0,
  max_runtime_min INTEGER,
  active_runtime_s INTEGER NOT NULL DEFAULT 0 CHECK (active_runtime_s >= 0),
  error TEXT,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  closed TEXT,
  cwd TEXT NOT NULL DEFAULT '' CHECK (
    cwd = '' OR (
      substr(cwd, 1, 1) != '/'
      AND substr(cwd, -1, 1) != '/'
      AND cwd != '.'
      AND cwd != '..'
      AND cwd != '.git'
      AND cwd NOT GLOB './*'
      AND cwd NOT GLOB '*/.'
      AND cwd NOT GLOB '*/./*'
      AND cwd NOT GLOB '../*'
      AND cwd NOT GLOB '*/..'
      AND cwd NOT GLOB '*/../*'
      AND cwd NOT GLOB '.git/*'
      AND cwd NOT GLOB '*/.git'
      AND cwd NOT GLOB '*/.git/*'
      AND instr(cwd, '//') = 0
      AND instr(cwd, char(92)) = 0
      AND instr(cwd, char(0)) = 0
    )
  ),
  CHECK (schedule_id IS NULL OR is_scheduled = 1),
  CHECK (is_scheduled = 0 OR (schedule_prompt IS NOT NULL AND length(trim(schedule_prompt, char(9, 10, 13, 32))) > 0)),
  CHECK (schedule_prompt IS NULL OR is_scheduled = 1),
  CHECK (is_scheduled = 0 OR (initiator_user_id IS NULL AND current_actor_user_id IS NULL AND cwd = '' AND status NOT IN ('waiting', 'classifier_halted')))
);
INSERT INTO sessions_new (id, workspace_id, initiator_user_id, current_actor_user_id, trigger_channel_id, trigger_thread_ref, schedule_id, is_scheduled, schedule_prompt, entry_mode, mode, status, title, workspace_read, approved_plan_md, approved_credential_ids, approved_mcp_server_ids, classifier_consecutive_denies, classifier_total_denies, classifier_deny_cap, scrub_sources, budget_usd, usage_usd, max_runtime_min, active_runtime_s, error, created, updated, closed)
  SELECT id, workspace_id, initiator_user_id, current_actor_user_id, trigger_channel_id, trigger_thread_ref, schedule_id, is_scheduled, schedule_prompt, entry_mode, mode, status, title, workspace_read, approved_plan_md, approved_credential_ids, approved_mcp_server_ids, classifier_consecutive_denies, classifier_total_denies, classifier_deny_cap, scrub_sources, budget_usd, usage_usd, max_runtime_min, active_runtime_s, error, created, updated, closed FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_new RENAME TO sessions;

CREATE INDEX sessions_thread ON sessions(trigger_channel_id, trigger_thread_ref);

CREATE TRIGGER sessions_return_pending AFTER UPDATE OF status ON sessions WHEN NEW.status = 'waiting' BEGIN
  UPDATE pending_messages SET returned = 1 WHERE session_id = NEW.id;
END;

CREATE TABLE session_events_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution')),
  kind TEXT NOT NULL CHECK (kind IN ('user_msg', 'trigger_msg', 'workspace_context_snapshot', 'skill_invocation', 'assistant_msg', 'tool_call', 'tool_result', 'classifier_decision', 'mode_transition', 'system_notice', 'context_compaction')),
  payload TEXT NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  created TEXT NOT NULL,
  UNIQUE(session_id, seq)
);
INSERT INTO session_events_new (id, session_id, seq, mode, kind, payload, tokens_in, tokens_out, usd, created)
  SELECT id, session_id, seq, mode, kind, payload, tokens_in, tokens_out, usd, created FROM session_events;
DROP TABLE session_events;
ALTER TABLE session_events_new RENAME TO session_events;

CREATE INDEX session_events_kind ON session_events(session_id, kind);
