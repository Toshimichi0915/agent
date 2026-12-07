CREATE TABLE workspaces_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('user', 'group')),
  owner_id TEXT NOT NULL,
  fs_path TEXT NOT NULL UNIQUE,
  quota_mb INTEGER NOT NULL DEFAULT 10240 CHECK (quota_mb > 0),
  egress_allow_cidrs TEXT NOT NULL DEFAULT '[]',
  always_enable_safety_checks INTEGER NOT NULL DEFAULT 0,
  approval_policy TEXT NOT NULL DEFAULT 'actor_or_admin' CHECK (approval_policy IN ('actor_or_admin', 'any_member')),
  max_daily_usd REAL NOT NULL DEFAULT 20 CHECK (max_daily_usd > 0),
  daily_usd REAL NOT NULL DEFAULT 20,
  default_session_usd REAL,
  config_invalid INTEGER NOT NULL DEFAULT 0,
  config_invalid_reason TEXT,
  ssh_enabled INTEGER NOT NULL DEFAULT 1 CHECK (ssh_enabled IN (0, 1)),
  ssh_allow_internal_egress INTEGER NOT NULL DEFAULT 0 CHECK (ssh_allow_internal_egress IN (0, 1)),
  web_allow_internal_egress INTEGER NOT NULL DEFAULT 0 CHECK (web_allow_internal_egress IN (0, 1)),
  created TEXT NOT NULL,
  model_preset_id TEXT,
  default_plan_time_limit_min INTEGER CHECK (default_plan_time_limit_min IS NULL OR default_plan_time_limit_min BETWEEN 1 AND 1440),
  default_execution_time_limit_min INTEGER CHECK (default_execution_time_limit_min IS NULL OR default_execution_time_limit_min BETWEEN 1 AND 1440),
  CHECK (daily_usd > 0 AND daily_usd <= max_daily_usd),
  CHECK (default_session_usd IS NULL OR (default_session_usd > 0 AND default_session_usd <= daily_usd)),
  UNIQUE(owner_kind, owner_id, name)
);
INSERT INTO workspaces_new (id, name, owner_kind, owner_id, fs_path, quota_mb, egress_allow_cidrs, always_enable_safety_checks, approval_policy, max_daily_usd, daily_usd,
    default_session_usd, config_invalid, config_invalid_reason, ssh_enabled, ssh_allow_internal_egress, web_allow_internal_egress, created, model_preset_id,
    default_plan_time_limit_min, default_execution_time_limit_min)
  SELECT id, name, owner_kind, owner_id, fs_path, quota_mb, egress_allow_cidrs, always_enable_safety_checks, approval_policy, max_daily_usd, daily_usd,
    default_session_usd, config_invalid, config_invalid_reason, ssh_enabled, ssh_allow_internal_egress, web_allow_internal_egress, created, model_preset_id,
    default_plan_time_limit_min, default_execution_time_limit_min
  FROM workspaces;
DROP TABLE workspaces;
ALTER TABLE workspaces_new RENAME TO workspaces;

ALTER TABLE sessions DROP COLUMN max_turns;
ALTER TABLE sessions DROP COLUMN turns;
