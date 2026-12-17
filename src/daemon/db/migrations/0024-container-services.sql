ALTER TABLE workspaces ADD COLUMN service_allow_internal_egress INTEGER NOT NULL DEFAULT 0 CHECK (service_allow_internal_egress IN (0, 1));

CREATE TABLE workspace_volumes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (
    length(name) BETWEEN 1 AND 64
    AND name GLOB '[a-z0-9]*'
    AND name NOT GLOB '*[^a-z0-9._-]*'
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleting')),
  last_service_name TEXT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  UNIQUE(id, workspace_id)
);
CREATE UNIQUE INDEX workspace_volumes_ws_name_active ON workspace_volumes(workspace_id, name) WHERE status = 'active';
CREATE INDEX workspace_volumes_ws_status ON workspace_volumes(workspace_id, status);
CREATE TABLE workspace_services (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (
    length(name) BETWEEN 1 AND 63
    AND name NOT GLOB '*[^a-z0-9-]*'
    AND substr(name, 1, 1) != '-'
    AND substr(name, length(name), 1) != '-'
  ),
  image TEXT NOT NULL CHECK (
    length(trim(image, char(9, 10, 13, 32))) > 0
    AND length(CAST(image AS BLOB)) <= 512
    AND instr(image, char(0)) = 0
    AND instr(image, char(10)) = 0
    AND instr(image, char(13)) = 0
  ),
  resolved_digest TEXT CHECK (
    resolved_digest IS NULL OR (
      resolved_digest GLOB 'sha256:*'
      AND length(resolved_digest) = 71
      AND substr(resolved_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  entrypoint TEXT CHECK (
    entrypoint IS NULL OR (
      json_valid(entrypoint)
      AND json_type(entrypoint) = 'array'
      AND json_array_length(entrypoint) BETWEEN 1 AND 32
      AND length(CAST(entrypoint AS BLOB)) <= 1024
      AND instr(entrypoint, char(0)) = 0
    )
  ),
  command TEXT CHECK (
    command IS NULL OR (
      json_valid(command)
      AND json_type(command) = 'array'
      AND json_array_length(command) BETWEEN 1 AND 64
      AND length(CAST(command AS BLOB)) <= 4096
      AND instr(command, char(0)) = 0
    )
  ),
  ports TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(ports)
    AND json_type(ports) = 'array'
    AND json_array_length(ports) BETWEEN 0 AND 8
  ),
  env_vars TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(env_vars)
    AND json_type(env_vars) = 'object'
    AND length(CAST(env_vars AS BLOB)) <= 8192
    AND instr(env_vars, char(0)) = 0
  ),
  credential_ids TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(credential_ids)
    AND json_type(credential_ids) = 'array'
  ),
  registry_credential_id TEXT,
  healthcheck_cmd TEXT CHECK (
    healthcheck_cmd IS NULL OR (
      length(trim(healthcheck_cmd, char(9, 10, 13, 32))) > 0
      AND length(CAST(healthcheck_cmd AS BLOB)) <= 1024
      AND instr(healthcheck_cmd, char(0)) = 0
    )
  ),
  memory_mb INTEGER CHECK (memory_mb IS NULL OR memory_mb >= 64),
  stop_grace_s INTEGER NOT NULL DEFAULT 10 CHECK (stop_grace_s BETWEEN 5 AND 60),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  last_error TEXT CHECK (last_error IS NULL OR last_error IN ('credential_revoked', 'image_pull_failed', 'disk_reset')),
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  UNIQUE(workspace_id, name),
  UNIQUE(id, workspace_id)
);
CREATE INDEX workspace_services_ws ON workspace_services(workspace_id, enabled);
CREATE INDEX workspace_services_reg_cred ON workspace_services(registry_credential_id) WHERE registry_credential_id IS NOT NULL;
CREATE TABLE workspace_service_volumes (
  service_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  mount_path TEXT NOT NULL CHECK (
    length(mount_path) BETWEEN 2 AND 1024
    AND substr(mount_path, 1, 1) = '/'
    AND substr(mount_path, -1, 1) != '/'
    AND mount_path NOT GLOB '*/../*'
    AND mount_path NOT GLOB '*/..'
    AND mount_path NOT GLOB '*/./*'
    AND mount_path NOT GLOB '*/.'
    AND instr(mount_path, '//') = 0
    AND instr(mount_path, char(92)) = 0
    AND instr(mount_path, char(0)) = 0
    AND instr(mount_path, ':') = 0
    AND instr(mount_path, ',') = 0
    AND mount_path NOT GLOB '*[' || char(1) || '-' || char(31) || char(127) || ']*'
  ),
  read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  PRIMARY KEY (service_id, mount_path),
  UNIQUE (service_id, volume_id),
  FOREIGN KEY (service_id, workspace_id) REFERENCES workspace_services(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (volume_id, workspace_id) REFERENCES workspace_volumes(id, workspace_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX workspace_service_volumes_one_rw ON workspace_service_volumes(volume_id) WHERE read_only = 0;
CREATE INDEX workspace_service_volumes_vol ON workspace_service_volumes(volume_id);

CREATE TABLE session_accesses_new (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('data_source', 'web', 'web_logs', 'trigger_channel', 'rollback', 'upload', 'browser', 'mcp', 'schedule_check', 'schedule_logs', 'service_logs')),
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

CREATE TABLE approvals_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('plan_to_execution', 'add_credential', 'add_mcp_server', 'rollback_to_plan', 'schedule_register', 'web_site_register', 'service_register', 'classifier_override')),
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  requested_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'voided')),
  decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  created TEXT NOT NULL,
  decided_at TEXT
);
INSERT INTO approvals_new SELECT * FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_new RENAME TO approvals;
CREATE UNIQUE INDEX approvals_one_pending ON approvals(session_id) WHERE status = 'pending';
