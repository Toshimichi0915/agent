CREATE TABLE subagent_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_parent_event_seq INTEGER NOT NULL CHECK (created_parent_event_seq >= 0),
  last_parent_tool_call_id TEXT NOT NULL,
  execution_mode TEXT NOT NULL DEFAULT 'foreground' CHECK (execution_mode IN ('foreground', 'background')),
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution')),
  agent_name TEXT NOT NULL CHECK (agent_name IN ('explore', 'general')),
  description TEXT NOT NULL CHECK (length(trim(description)) > 0 AND length(CAST(description AS BLOB)) <= 120),
  prompt TEXT NOT NULL,
  cwd TEXT NOT NULL DEFAULT '.',
  model_tier TEXT NOT NULL CHECK (model_tier IN ('inherit', 'fast')),
  browser INTEGER NOT NULL DEFAULT 0 CHECK (browser IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'max_turns_reached', 'cancelled', 'interrupted', 'halted', 'failed', 'aborted')),
  error TEXT,
  delivered_at TEXT,
  turns_used INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0),
  resume_count INTEGER NOT NULL DEFAULT 0 CHECK (resume_count >= 0),
  classifier_consecutive_denies INTEGER NOT NULL DEFAULT 0 CHECK (classifier_consecutive_denies >= 0),
  usage_usd REAL NOT NULL DEFAULT 0 CHECK (usage_usd >= 0),
  pi_flagged INTEGER NOT NULL DEFAULT 0 CHECK (pi_flagged IN (0, 1)),
  summary TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  started TEXT NOT NULL,
  updated TEXT NOT NULL,
  finished TEXT,
  CHECK (execution_mode = 'background' OR status = 'running' OR delivered_at IS NOT NULL)
);
CREATE INDEX subagent_runs_session ON subagent_runs(session_id, created);
CREATE INDEX subagent_runs_undelivered ON subagent_runs(session_id) WHERE execution_mode = 'background' AND delivered_at IS NULL AND status <> 'running';
CREATE TABLE subagent_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES subagent_runs(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  invocation INTEGER NOT NULL DEFAULT 0 CHECK (invocation >= 0),
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution')),
  kind TEXT NOT NULL CHECK (kind IN ('task_prompt', 'assistant_msg', 'tool_call', 'tool_result', 'classifier_decision', 'system_notice')),
  payload TEXT NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  created TEXT NOT NULL,
  UNIQUE(run_id, seq)
);
CREATE INDEX subagent_events_session ON subagent_events(session_id, kind);
