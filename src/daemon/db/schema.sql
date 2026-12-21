-- Auth & Tenancy
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT,               -- Argon2id (nullable if passkey-only)
  role TEXT NOT NULL CHECK (role IN ('system_admin', 'member')),
  disabled INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL,
  custom_instructions TEXT NOT NULL DEFAULT '' CHECK (length(CAST(custom_instructions AS BLOB)) <= 16384 AND instr(custom_instructions, char(0)) = 0) -- personal instructions loaded into the sessions this user drives
);
-- Personal skills, available to their owner in every workspace they can use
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
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL,
  device TEXT,
  created TEXT NOT NULL,
  last_use TEXT
);
CREATE TABLE user_ssh_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name, char(9, 10, 13, 32))) > 0),
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL UNIQUE, -- SHA-256 ('SHA256:...')
  created TEXT NOT NULL,
  last_use TEXT
);
CREATE INDEX user_ssh_keys_user ON user_ssh_keys(user_id);
CREATE TABLE ssh_host_keys (
  algorithm TEXT PRIMARY KEY CHECK (algorithm IN ('ssh-ed25519')),
  encrypted_private_key BLOB NOT NULL,
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE TABLE enroll_codes (
  code_hash TEXT PRIMARY KEY,       -- SHA-256 hex (never store plaintext)
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('system_admin', 'member')),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE console_sessions (
  hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device TEXT,
  address TEXT,
  created TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
-- 1-to-1 per-platform mapping (paired with integrations UNIQUE(platform))
CREATE TABLE user_external_ids (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('slack', 'discord', 'github')),
  external_id TEXT NOT NULL,
  PRIMARY KEY (platform, external_id),
  UNIQUE (user_id, platform)
);
CREATE TABLE groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL
);
CREATE TABLE group_members (
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_admin INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, user_id)
);

-- Encrypted Providers, Integrations & Unified ACLs (AES-256-GCM via ~/.hortus/master.key)
-- llm_providers stores LLM provider keys, web search keys under 'search:<provider>' (e.g., 'search:brave'), and embedding keys under 'embedding:<provider>'
CREATE TABLE llm_providers (
  name TEXT PRIMARY KEY,
  encrypted_config BLOB NOT NULL,
  updated TEXT NOT NULL
);
-- At most 1 integration per platform (1 Slack workspace, 1 Discord bot, 1 GitHub App)
CREATE TABLE integrations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL CHECK (platform IN ('slack', 'discord', 'github')),
  encrypted_config BLOB NOT NULL,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  UNIQUE(platform)
);
-- Single-resource deletion atomically removes polymorphic resource_acls & workspace_resources rows
CREATE TABLE resource_acls (
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('data_source', 'trigger_channel', 'credential', 'mcp_server')),
  resource_id TEXT NOT NULL,
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('user', 'group')),
  principal_id TEXT NOT NULL,
  PRIMARY KEY (resource_kind, resource_id, principal_kind, principal_id)
);

-- Workspaces & Flat Uploads
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('user', 'group')),
  owner_id TEXT NOT NULL,
  fs_path TEXT NOT NULL UNIQUE,
  quota_mb INTEGER NOT NULL DEFAULT 10240 CHECK (quota_mb > 0), -- System Admin ceiling
  egress_allow_cidrs TEXT NOT NULL DEFAULT '[]', -- System Admin only: [{ "cidr": "...", "ports"?: [...] }]
  always_enable_safety_checks INTEGER NOT NULL DEFAULT 0,
  approval_policy TEXT NOT NULL DEFAULT 'actor_or_admin' CHECK (approval_policy IN ('actor_or_admin', 'any_member')),
  max_daily_usd REAL NOT NULL DEFAULT 20 CHECK (max_daily_usd > 0), -- System Admin ceiling
  daily_usd REAL NOT NULL DEFAULT 20,      -- Workspace Admin adjusts freely (<= max_daily_usd)
  default_session_usd REAL,                -- Optional Workspace Admin per-session default (<= daily_usd)
  config_invalid INTEGER NOT NULL DEFAULT 0,
  config_invalid_reason TEXT,
  ssh_enabled INTEGER NOT NULL DEFAULT 1 CHECK (ssh_enabled IN (0, 1)),
  ssh_allow_internal_egress INTEGER NOT NULL DEFAULT 0 CHECK (ssh_allow_internal_egress IN (0, 1)), -- System Admin only
  web_allow_internal_egress INTEGER NOT NULL DEFAULT 0 CHECK (web_allow_internal_egress IN (0, 1)), -- System Admin only
  created TEXT NOT NULL,
  model_preset_id TEXT, -- a model preset id from hortusd.json; NULL follows the default preset
  default_plan_time_limit_min INTEGER CHECK (default_plan_time_limit_min IS NULL OR default_plan_time_limit_min BETWEEN 1 AND 1440),
  default_execution_time_limit_min INTEGER CHECK (default_execution_time_limit_min IS NULL OR default_execution_time_limit_min BETWEEN 1 AND 1440),
  custom_instructions TEXT NOT NULL DEFAULT '' CHECK (length(CAST(custom_instructions AS BLOB)) <= 16384 AND instr(custom_instructions, char(0)) = 0), -- Workspace Admin-managed instructions loaded into every session here
  service_allow_internal_egress INTEGER NOT NULL DEFAULT 0 CHECK (service_allow_internal_egress IN (0, 1)), -- System Admin only
  CHECK (daily_usd > 0 AND daily_usd <= max_daily_usd),
  CHECK (default_session_usd IS NULL OR (default_session_usd > 0 AND default_session_usd <= daily_usd)),
  UNIQUE(owner_kind, owner_id, name)
);
CREATE TABLE workspace_uploads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  uploaded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  filename TEXT NOT NULL,
  stored_name TEXT NOT NULL,        -- '<id>_<sanitized_filename>'
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  pi_flagged INTEGER NOT NULL DEFAULT 0,
  vision_type TEXT,                 -- sniffed image type when the bytes can be shown to the model, else NULL
  created TEXT NOT NULL,
  UNIQUE(workspace_id, stored_name)
);
-- Web apps hosted from a workspace. Start commands live only here, never in workspace files.
CREATE TABLE workspace_web_sites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64 AND name NOT GLOB '*[^a-zA-Z0-9_-]*'),
  subdomain TEXT NOT NULL UNIQUE CHECK (
    length(subdomain) BETWEEN 1 AND 63
    AND subdomain NOT GLOB '*[^a-z0-9-]*'
    AND substr(subdomain, 1, 1) != '-'
    AND substr(subdomain, length(subdomain), 1) != '-'
  ),
  command TEXT NOT NULL CHECK (length(trim(command, char(9, 10, 13, 32))) > 0 AND length(CAST(command AS BLOB)) <= 4096 AND instr(command, char(0)) = 0),
  port INTEGER NOT NULL CHECK (port BETWEEN 1024 AND 65535),
  cwd TEXT NOT NULL DEFAULT '.' CHECK (
    length(trim(cwd, char(9, 10, 13, 32))) > 0
    AND substr(cwd, 1, 1) != '/'
    AND cwd != '..'
    AND cwd NOT GLOB '../*'
    AND cwd NOT GLOB '*/..'
    AND cwd NOT GLOB '*/../*'
    AND instr(cwd, char(92)) = 0
    AND instr(cwd, char(0)) = 0
  ),
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
  credential_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(credential_ids) AND json_type(credential_ids) = 'array'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_error TEXT,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  cache_mode TEXT NOT NULL DEFAULT 'static_assets' CHECK (cache_mode IN ('static_assets', 'respect_origin', 'bypass')),
  sign_in_epoch INTEGER NOT NULL DEFAULT 0, -- sealed into sign-in cookies; goes up when a private app becomes public or gives up its subdomain, which ends its sign-ins
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1), -- bumped on every edit, switch and revocation; a pending request to change the app is cancelled with it
  UNIQUE(workspace_id, name),
  UNIQUE(workspace_id, port)
);
CREATE INDEX workspace_web_sites_ws ON workspace_web_sites(workspace_id, enabled);

-- Named data volumes on the workspace's services disk. 'deleting' rows stay until the data is really gone.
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
-- Containers that run next to a workspace. Their settings live only here, never in workspace files.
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
  registry_credential_id TEXT, -- no foreign key, so revalidate() sees a deleted credential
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
-- A volume in use can't be deleted, and only one service can mount it for writing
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

-- Relay. Private keys are PKCS#8 DER under AES-256-GCM
-- One row in use, plus at most one 'pending' while enrolling again. joined = 1 from the first AUTH_OK until the relay was told that this instance left or the daemon gave up telling it
CREATE TABLE relay_enrollments (
  public_key TEXT PRIMARY KEY,      -- raw Ed25519 key, base64url
  encrypted_private_key BLOB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'enrolled', 'leaving')),
  endpoint TEXT NOT NULL,
  token_id TEXT,                    -- what a retry with the same enrollment token is recognised by
  encrypted_login BLOB,             -- JSON under AES-256-GCM: the codes of an unfinished `hortus relay login`
  instance_id TEXT,
  console_host TEXT,
  web_base_domain TEXT,
  policy TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(policy) AND json_type(policy) = 'object'),
  joined INTEGER NOT NULL DEFAULT 0 CHECK (joined IN (0, 1)),
  leaving_since TEXT,               -- when an admin turned relay use off
  CHECK ((status = 'pending') = (instance_id IS NULL)),
  CHECK ((status = 'pending') = (console_host IS NULL)),
  CHECK ((status = 'leaving') = (leaving_since IS NOT NULL))
);
CREATE UNIQUE INDEX relay_enrollments_one_each ON relay_enrollments((status = 'pending'));
-- conn_ids of every HELLO of the last 10 minutes, stored before sending, to tell our own connections from another daemon with the same identity
CREATE TABLE relay_conn_ids (
  id TEXT PRIMARY KEY,
  created TEXT NOT NULL
);
-- When each alert about the relay was last sent, so that a lasting problem is reported once, or once a day, across restarts
CREATE TABLE relay_alerts (
  key TEXT PRIMARY KEY,
  sent TEXT NOT NULL
);
CREATE TABLE relay_acme_accounts (
  directory_url TEXT PRIMARY KEY,
  encrypted_private_key BLOB NOT NULL,
  account_url TEXT,                 -- NULL until the CA has registered the key
  terms_accepted TEXT               -- when an admin accepted the CA's terms
);
-- name is a host name or '*.<web base domain>'
CREATE TABLE relay_certificates (
  name TEXT NOT NULL,
  directory_url TEXT NOT NULL,
  encrypted_private_key BLOB NOT NULL,
  chain TEXT NOT NULL,              -- PEM, leaf first
  not_before TEXT NOT NULL,
  not_after TEXT NOT NULL,
  PRIMARY KEY (name, directory_url)
);
-- the latest order for each name at each CA, and those of the last hour; written before the CA is asked, so that a crash can't repeat orders
CREATE TABLE relay_acme_orders (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  directory_url TEXT NOT NULL,
  started TEXT NOT NULL,
  failures INTEGER NOT NULL,        -- in a row, counting this order until it succeeds
  retry_at TEXT NOT NULL,           -- when hortus orders again by itself
  held_until TEXT,                  -- the CA or the relay asked for no order before, not even one that an admin asks for
  error TEXT,                       -- code of the last failure
  order_url TEXT,                   -- set with the key once the CA may issue: the order is then resumed, never repeated
  encrypted_private_key BLOB,
  CHECK ((order_url IS NULL) = (encrypted_private_key IS NULL))
);
-- DNS-01 records asked for with ACME_DNS01_SET and not confirmed as removed; the relay removes them itself 300 seconds after 'created'
CREATE TABLE relay_dns01_records (
  target TEXT NOT NULL CHECK (target IN ('web_base', 'console')),
  txt_value TEXT NOT NULL,
  created TEXT NOT NULL,
  PRIMARY KEY (target, txt_value)
);
-- What the relay last reported for an app and its site host name
CREATE TABLE relay_sites (
  site_id TEXT PRIMARY KEY REFERENCES workspace_web_sites(id) ON DELETE CASCADE,
  rejection TEXT,
  edge_status TEXT CHECK (edge_status IN ('provisioning_tls', 'active')),
  edge_error TEXT,
  edge_message TEXT,
  edge_cert_not_after TEXT,
  purge_wanted_since TEXT,          -- an automatic cache purge the relay has not confirmed yet
  purge_alerted INTEGER NOT NULL DEFAULT 0 CHECK (purge_alerted IN (0, 1)),
  purge_count INTEGER NOT NULL DEFAULT 0      -- how often the app started serving; a purge sent before the last time doesn't count
);
-- An app's custom domain. Statuses are the relay's, except 'paused_disabled' and 'paused_private', which only hortus sets
CREATE TABLE relay_domains (
  site_id TEXT PRIMARY KEY REFERENCES workspace_web_sites(id) ON DELETE CASCADE,
  domain TEXT NOT NULL UNIQUE,
  www_redirect INTEGER NOT NULL DEFAULT 0 CHECK (www_redirect IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending_dns' CHECK (status IN (
    'pending_dns', 'provisioning_tls', 'active', 'paused_quota', 'blocked', 'error', 'paused_disabled', 'paused_private'
  )),
  www_status TEXT NOT NULL DEFAULT 'disabled' CHECK (www_status IN ('disabled', 'pending_dns', 'provisioning_tls', 'active', 'error')),
  error TEXT,
  www_error TEXT,
  message TEXT,
  cert_not_after TEXT,
  observed TEXT CHECK (observed IS NULL OR json_valid(observed)),
  observed_www TEXT CHECK (observed_www IS NULL OR json_valid(observed_www)),
  checked_at TEXT
);

-- Data Sources, External-Content FTS5 & Trigger Channels
-- Pinned workspace_logs data source uses name = 'workspace-logs:' || owner_workspace_id; write-time check ensures synced data_sources.kind matches integrations.platform
CREATE TABLE data_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('slack','discord','github','push','workspace_logs')),
  owner_workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  integration_id TEXT REFERENCES integrations(id) ON DELETE RESTRICT,
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  integrity TEXT NOT NULL CHECK (integrity IN ('CLEAN', 'TAINTED')),
  source_config TEXT NOT NULL DEFAULT '{}',
  ingest_token_hash TEXT,           -- SHA-256 hex bearer token for kind='push'
  cursor TEXT,
  last_sync TEXT,
  created TEXT NOT NULL,
  CHECK ((kind = 'workspace_logs') = (owner_workspace_id IS NOT NULL)),
  CHECK ((kind IN ('slack', 'discord', 'github')) = (integration_id IS NOT NULL)),
  CHECK ((kind = 'push') = (ingest_token_hash IS NOT NULL))
);
CREATE UNIQUE INDEX data_sources_workspace_logs_unique ON data_sources(owner_workspace_id) WHERE owner_workspace_id IS NOT NULL;
-- Upserts MUST use INSERT ... ON CONFLICT(data_source_id, doc_id) DO UPDATE (never INSERT OR REPLACE, which cascade-deletes data_source_attachments and desyncs FTS5 under default recursive_triggers=OFF)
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
  search_hash TEXT,
  chunks_dirty INTEGER NOT NULL DEFAULT 1 CHECK (chunks_dirty IN (0, 1)),
  UNIQUE(data_source_id, doc_id)
);
CREATE INDEX data_source_documents_cursor ON data_source_documents(data_source_id, updated, id);
CREATE INDEX data_source_documents_ds_ts ON data_source_documents(data_source_id, ts DESC, id DESC);
CREATE INDEX data_source_documents_search_dirty ON data_source_documents(id) WHERE search_hash IS NULL;
CREATE INDEX data_source_documents_chunks_dirty ON data_source_documents(id) WHERE chunks_dirty = 1;
CREATE VIRTUAL TABLE data_source_search_fts USING fts5(title, author, body, content='data_source_documents', content_rowid='id', tokenize='trigram');
CREATE VIRTUAL TABLE data_source_terms_fts USING fts5(
  title,
  author,
  body,
  content='',
  contentless_delete=1,
  tokenize="unicode61 tokenchars '_%.-'"
);
CREATE TRIGGER data_source_documents_ai AFTER INSERT ON data_source_documents BEGIN
  INSERT INTO data_source_search_fts(rowid, title, author, body) VALUES (new.id, new.title, new.author, new.body);
END;
CREATE TRIGGER data_source_documents_ad AFTER DELETE ON data_source_documents BEGIN
  INSERT INTO data_source_search_fts(data_source_search_fts, rowid, title, author, body) VALUES ('delete', old.id, old.title, old.author, old.body);
  DELETE FROM data_source_terms_fts WHERE rowid = old.id;
END;
CREATE TRIGGER data_source_documents_au AFTER UPDATE OF title, author, body ON data_source_documents
WHEN old.title IS NOT new.title OR old.author IS NOT new.author OR old.body IS NOT new.body BEGIN
  INSERT INTO data_source_search_fts(data_source_search_fts, rowid, title, author, body) VALUES ('delete', old.id, old.title, old.author, old.body);
  INSERT INTO data_source_search_fts(rowid, title, author, body) VALUES (new.id, new.title, new.author, new.body);
END;
CREATE TABLE data_source_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_rowid INTEGER NOT NULL REFERENCES data_source_documents(id) ON DELETE CASCADE,
  data_source_id TEXT NOT NULL REFERENCES data_sources(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  char_start INTEGER NOT NULL CHECK (char_start >= 0),
  char_end INTEGER NOT NULL CHECK (char_end >= char_start),
  line_start INTEGER NOT NULL CHECK (line_start >= 1),
  line_end INTEGER NOT NULL CHECK (line_end >= line_start),
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  embedding BLOB,
  embedding_model TEXT,
  embed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (embed_attempts BETWEEN 0 AND 5),
  retry_after TEXT,
  embed_error TEXT CHECK (embed_error IS NULL OR (length(trim(embed_error, char(9, 10, 13, 32))) > 0 AND length(CAST(embed_error AS BLOB)) <= 256 AND instr(embed_error, char(0)) = 0)),
  UNIQUE(doc_rowid, chunk_index),
  CHECK (
    (embedding IS NOT NULL AND typeof(embedding) = 'blob' AND embedding_model IS NOT NULL AND length(embedding_model) > 0 AND embed_attempts = 0 AND retry_after IS NULL AND embed_error IS NULL AND length(embedding) BETWEEN 16 AND 16384 AND length(embedding) % 4 = 0)
    OR (embedding IS NULL AND embed_attempts = 0 AND embedding_model IS NULL AND retry_after IS NULL AND embed_error IS NULL)
    OR (embedding IS NULL AND embedding_model IS NOT NULL AND length(embedding_model) > 0 AND embed_error IS NOT NULL AND ((embed_attempts BETWEEN 1 AND 4 AND retry_after IS NOT NULL AND length(retry_after) > 0) OR (embed_attempts = 5 AND retry_after IS NULL)))
  )
);
CREATE INDEX data_source_chunks_pending ON data_source_chunks(retry_after, id DESC) WHERE embedding IS NULL AND embed_attempts < 5;
CREATE INDEX data_source_chunks_failed ON data_source_chunks(data_source_id) WHERE embedding IS NULL AND embed_attempts >= 5;
CREATE INDEX data_source_chunks_dedup ON data_source_chunks(data_source_id, content_sha256, embedding_model);
CREATE INDEX data_source_chunks_ready ON data_source_chunks(doc_rowid, embedding_model) WHERE embedding IS NOT NULL;
CREATE INDEX data_source_chunks_ds_ready ON data_source_chunks(data_source_id, embedding_model) WHERE embedding IS NOT NULL;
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
CREATE INDEX data_source_attachments_doc ON data_source_attachments(data_source_id, doc_id);
-- Trigger Channel binding (workspace_id) is System Admin only (max 1 workspace per channel, BLP-checked); write-time check ensures trigger_channels.platform equals its referenced integrations.platform
CREATE TABLE trigger_channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  integration_id TEXT NOT NULL REFERENCES integrations(id) ON DELETE RESTRICT,
  platform TEXT NOT NULL CHECK (platform IN ('slack', 'discord', 'github')),
  external_channel_id TEXT NOT NULL,
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  integrity TEXT NOT NULL CHECK (integrity IN ('CLEAN', 'TAINTED')),
  trigger_mode TEXT NOT NULL DEFAULT 'mention' CHECK (trigger_mode IN ('mention', 'dm', 'all')),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  created TEXT NOT NULL,
  UNIQUE(platform, external_channel_id)
);
-- Signed GitHub webhook bodies already handled; a row lives for the replay window after the event's own timestamp (expires = epoch ms)
CREATE TABLE github_deliveries (
  signature TEXT PRIMARY KEY,
  expires INTEGER NOT NULL
);

-- Credentials, Host-Executed Remote-HTTP MCP Servers & Workspace Resource Links
-- Edit/refresh/delete of PRIVATE entries authorized strictly by live scope (independent of created_by_user_id); 'global'/PUBLIC/non-administered-ACL entries require System Admin
-- env keys validated against [A-Za-z_][A-Za-z0-9_]* (stored at /run/hortus-secrets/env/<credential_id>.json); storage_state at /run/hortus-secrets/storage/<credential_id>.json
CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope = 'global' OR scope GLOB 'group:?*' OR scope GLOB 'user:?*'), -- 'global' | 'group:<id>' | 'user:<id>'
  name TEXT NOT NULL CHECK (length(name) > 0 AND name NOT GLOB '*[^a-zA-Z0-9_-]*'),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('env', 'storage_state')),
  description TEXT NOT NULL DEFAULT '',
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  target_domains TEXT NOT NULL DEFAULT '[]', -- suffix-matched Login VM export filter
  encrypted_blob BLOB NOT NULL,     -- AES-256-GCM: env = [{key,value,secret}], storage_state = Playwright JSON
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  UNIQUE(scope, name)
);
-- encrypted_headers: AES-256-GCM [{ "name", "value", "secret": true }] (CR/LF rejected; never enters VM tmpfs)
CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope = 'global' OR scope GLOB 'group:?*' OR scope GLOB 'user:?*'), -- 'global' | 'group:<id>' | 'user:<id>'
  name TEXT NOT NULL CHECK (length(name) > 0 AND name NOT GLOB '*[^a-zA-Z0-9_-]*' AND instr(name, '__') = 0),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  url TEXT NOT NULL CHECK (url GLOB 'http://?*' OR url GLOB 'https://?*'), -- scheme normalized lowercase at write-time
  encrypted_headers BLOB NOT NULL,  -- AES-256-GCM ('[]' if none)
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  integrity TEXT NOT NULL DEFAULT 'TAINTED' CHECK (integrity IN ('CLEAN', 'TAINTED')),
  description TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  UNIQUE(scope, name)
);
CREATE TABLE workspace_resources (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('data_source', 'credential', 'mcp_server')),
  resource_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, resource_kind, resource_id)
);

-- Schedules, Check Runs, Sessions, Events, Accesses & Approvals
-- check_kind 'none' starts a session on every run; the other kinds run a check first and act only when it finds a problem
CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL, -- Console creator or decided_by_user_id on schedule_register approval
  name TEXT NOT NULL CHECK (length(trim(name, char(9, 10, 13, 32))) > 0),
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution', 'script')),
  prompt TEXT CHECK (prompt IS NULL OR length(CAST(prompt AS BLOB)) <= 32768), -- non-blank for plan/execution; NULL or empty for script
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
  check_cursor TEXT,                -- data_source checks: JSON {updated, id} of the last document already acted on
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
  CHECK ((check_kind IN ('http', 'web_site', 'data_source')) = (check_config IS NOT NULL)),
  CHECK (check_kind = 'web_site' OR check_web_site_id IS NULL),
  CHECK (check_kind = 'data_source' OR check_data_source_id IS NULL),
  CHECK (check_kind = 'data_source' OR check_cursor IS NULL),
  CHECK (check_kind != 'data_source' OR (retrigger_policy = 'cooldown' AND trigger_after_failures = 1))
);
-- The last 50 checks of each schedule; repeated identical skips update the newest row instead of adding one
CREATE TABLE schedule_check_runs (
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
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  initiator_user_id TEXT REFERENCES users(id) ON DELETE SET NULL, -- NULL when is_scheduled = 1
  current_actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL, -- updated on Console turns, waiting-only Trigger replies, Enter Execution & Console waiting actions; NULL when is_scheduled = 1
  trigger_channel_id TEXT REFERENCES trigger_channels(id) ON DELETE SET NULL,
  trigger_thread_ref TEXT,
  schedule_id TEXT REFERENCES schedules(id) ON DELETE SET NULL,
  is_scheduled INTEGER NOT NULL DEFAULT 0 CHECK (is_scheduled IN (0, 1)), -- immutable scheduled flag
  schedule_prompt TEXT,             -- immutable non-blank snapshot of schedules.prompt when is_scheduled = 1 (seeds turn 1; survives schedule edits/ON DELETE SET NULL)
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
  max_runtime_min INTEGER,          -- NULL resolves per current mode when is_scheduled = 0; copied from schedules.max_runtime_min when is_scheduled = 1
  active_runtime_s INTEGER NOT NULL DEFAULT 0 CHECK (active_runtime_s >= 0), -- accumulated across active running spans (preserves scheduled total active runtime across awaiting_approval & daemon restarts)
  error TEXT,                       -- e.g., 'quota_exceeded', 'host_disk_low', 'credential_revoked', 'resource_revoked', 'user_disabled', 'access_revoked', 'schedule_unauthorized', 'schedule_deleted', 'daemon_restarted', 'classifier_halted', 'secret_sync_failed'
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
  ), -- default working directory relative to /workspace ('' = /workspace); fixed for the session's life, not a chroot
  CHECK (schedule_id IS NULL OR is_scheduled = 1),
  CHECK (is_scheduled = 0 OR (schedule_prompt IS NOT NULL AND length(trim(schedule_prompt, char(9, 10, 13, 32))) > 0)),
  CHECK (schedule_prompt IS NULL OR is_scheduled = 1),
  CHECK (is_scheduled = 0 OR (initiator_user_id IS NULL AND current_actor_user_id IS NULL AND cwd = '' AND status NOT IN ('waiting', 'classifier_halted')))
);
CREATE INDEX sessions_thread ON sessions(trigger_channel_id, trigger_thread_ref);
CREATE INDEX sessions_ws_updated ON sessions(workspace_id, updated DESC, id DESC);
-- Scrubbed transcript (64 KB tool-result cap), context_compaction checkpoints, classifier decisions, mode transitions & per-event cost (screenshots stored by blob_id)
CREATE TABLE session_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'execution')),
  kind TEXT NOT NULL CHECK (kind IN ('user_msg', 'trigger_msg', 'workspace_context_snapshot', 'skill_invocation', 'assistant_msg', 'tool_call', 'tool_result', 'classifier_decision', 'mode_transition', 'system_notice', 'context_compaction')),
  payload TEXT NOT NULL,            -- JSON (monotonic secret-scrubbed; 64 KB head+tail cap on all text tool_result; AGENTS.md files attached to tool_result and skill_invocation live in injectedInstructions, outside that cap; 'workspace_context_snapshot' holds the instructions and skill list a phase started with; 'skill_invocation' is a skill a person invoked with /name; 'trigger_msg' carries source_channel_id, confidentiality, integrity; 'mode_transition' marks phase-reset [submit_plan Declassification, Rollback] vs non-resetting [Clean Plan Fast-Switch]; 'context_compaction' & agent replay strictly consider seq > latest phase-reset mode_transition and are excluded from Gates A/B/C)
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  created TEXT NOT NULL,
  UNIQUE(session_id, seq)
);
CREATE INDEX session_events_kind ON session_events(session_id, kind);
-- Monotonic upsert: PRIVATE wins over PUBLIC, TAINTED wins over CLEAN, MAX(pi_flagged)
CREATE TABLE session_accesses (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('data_source', 'web', 'web_logs', 'trigger_channel', 'rollback', 'upload', 'browser', 'mcp', 'schedule_check', 'schedule_logs', 'service_logs')),
  source_ref TEXT NOT NULL,
  confidentiality TEXT NOT NULL CHECK (confidentiality IN ('PUBLIC', 'PRIVATE')),
  integrity TEXT NOT NULL CHECK (integrity IN ('CLEAN', 'TAINTED')),
  pi_flagged INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT NOT NULL,
  PRIMARY KEY (session_id, source_kind, source_ref)
);
-- Agent-initiated & classifier approvals only (Console waiting Execution actions apply synchronously with zero approvals row)
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('plan_to_execution', 'add_credential', 'add_mcp_server', 'rollback_to_plan', 'schedule_register', 'schedule_update', 'web_site_register', 'web_site_update', 'service_register', 'service_update', 'classifier_override')),
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  requested_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  payload TEXT NOT NULL,            -- JSON
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'voided')),
  decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  created TEXT NOT NULL,
  decided_at TEXT,
  record TEXT                       -- JSON ApprovalRecord: what the request referred to and what the approver changed, kept as it was; NULL = decided before schema 25
);
CREATE UNIQUE INDEX approvals_one_pending ON approvals(session_id) WHERE status = 'pending';

-- Notifications & Daily Usage
-- Per-recipient fan-out (independent read state); inbox reads & external dispatch filter users.disabled = 0 and live V(W); group removal deletes removed user's rows for G's workspaces
CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  title TEXT NOT NULL,
  console_url TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL
);
CREATE INDEX notifications_user_ws ON notifications(user_id, workspace_id, read);
-- slack_dm / discord_dm are user-owned only (workspaces use webhook); recipients derive strictly & unambiguously from verified user_external_ids (config_encrypted = '{}');
-- write-time check ensures integrations.platform matches slack_dm ('slack') / discord_dm ('discord') and events is ["*"] or a non-empty list of known event_types (rejecting []; use enabled = 0 to mute)
CREATE TABLE notification_channels (
  id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('user', 'workspace')),
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('slack_dm', 'discord_dm', 'webhook')),
  integration_id TEXT REFERENCES integrations(id) ON DELETE CASCADE,
  config_encrypted BLOB NOT NULL,   -- AES-256-GCM
  events TEXT NOT NULL DEFAULT '["*"]', -- JSON array: '["*"]' or non-empty event_type allowlist
  enabled INTEGER NOT NULL DEFAULT 1,
  CHECK ((kind = 'webhook') = (integration_id IS NULL)),
  CHECK (kind = 'webhook' OR owner_kind = 'user'),
  CHECK (json_valid(events) AND json_type(events) = 'array' AND json_array_length(events) > 0)
);
CREATE TABLE usage_daily (
  day TEXT NOT NULL,                -- UTC YYYY-MM-DD
  bucket TEXT NOT NULL,             -- 'global' | 'workspace:<id>'
  tokens INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, bucket)
);
-- Messages sent while the agent works; handed to the agent after its current step. returned = 1 once the turn ended without taking them: only the author sees them then, to take back into the message box
CREATE TABLE pending_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  attachment_ids TEXT NOT NULL DEFAULT '[]',
  returned INTEGER NOT NULL DEFAULT 0 CHECK (returned IN (0, 1)),
  created TEXT NOT NULL
);
CREATE INDEX pending_messages_session ON pending_messages(session_id);
CREATE TRIGGER sessions_return_pending AFTER UPDATE OF status ON sessions WHEN NEW.status = 'waiting' BEGIN
  UPDATE pending_messages SET returned = 1 WHERE session_id = NEW.id;
END;
-- Subagents the agent started (one level deep). They share the parent session's sandbox, budget and safety state; a background run's result waits here (delivered_at IS NULL) until it is handed to the agent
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
-- Each subagent's own transcript, shown in the Console and replayed when the agent gives it a follow-up task; never part of the parent's transcript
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
