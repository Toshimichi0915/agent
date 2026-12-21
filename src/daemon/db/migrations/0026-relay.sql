ALTER TABLE workspace_web_sites ADD COLUMN cache_mode TEXT NOT NULL DEFAULT 'static_assets' CHECK (cache_mode IN ('static_assets', 'respect_origin', 'bypass'));
ALTER TABLE workspace_web_sites ADD COLUMN sign_in_epoch INTEGER NOT NULL DEFAULT 0;
UPDATE workspace_web_sites SET sign_in_epoch = 1 WHERE visibility = 'public';
CREATE TABLE relay_enrollments (
  public_key TEXT PRIMARY KEY,
  encrypted_private_key BLOB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'enrolled', 'leaving')),
  endpoint TEXT NOT NULL,
  token_id TEXT,
  encrypted_login BLOB,
  instance_id TEXT,
  console_host TEXT,
  web_base_domain TEXT,
  policy TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(policy) AND json_type(policy) = 'object'),
  joined INTEGER NOT NULL DEFAULT 0 CHECK (joined IN (0, 1)),
  leaving_since TEXT,
  CHECK ((status = 'pending') = (instance_id IS NULL)),
  CHECK ((status = 'pending') = (console_host IS NULL)),
  CHECK ((status = 'leaving') = (leaving_since IS NOT NULL))
);
CREATE UNIQUE INDEX relay_enrollments_one_each ON relay_enrollments((status = 'pending'));
CREATE TABLE relay_conn_ids (
  id TEXT PRIMARY KEY,
  created TEXT NOT NULL
);
CREATE TABLE relay_alerts (
  key TEXT PRIMARY KEY,
  sent TEXT NOT NULL
);
CREATE TABLE relay_acme_accounts (
  directory_url TEXT PRIMARY KEY,
  encrypted_private_key BLOB NOT NULL,
  account_url TEXT,
  terms_accepted TEXT
);
CREATE TABLE relay_certificates (
  name TEXT NOT NULL,
  directory_url TEXT NOT NULL,
  encrypted_private_key BLOB NOT NULL,
  chain TEXT NOT NULL,
  not_before TEXT NOT NULL,
  not_after TEXT NOT NULL,
  PRIMARY KEY (name, directory_url)
);
CREATE TABLE relay_acme_orders (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  directory_url TEXT NOT NULL,
  started TEXT NOT NULL,
  failures INTEGER NOT NULL,
  retry_at TEXT NOT NULL,
  held_until TEXT,
  error TEXT,
  order_url TEXT,
  encrypted_private_key BLOB,
  CHECK ((order_url IS NULL) = (encrypted_private_key IS NULL))
);
CREATE TABLE relay_dns01_records (
  target TEXT NOT NULL CHECK (target IN ('web_base', 'console')),
  txt_value TEXT NOT NULL,
  created TEXT NOT NULL,
  PRIMARY KEY (target, txt_value)
);
CREATE TABLE relay_sites (
  site_id TEXT PRIMARY KEY REFERENCES workspace_web_sites(id) ON DELETE CASCADE,
  rejection TEXT,
  edge_status TEXT CHECK (edge_status IN ('provisioning_tls', 'active')),
  edge_error TEXT,
  edge_message TEXT,
  edge_cert_not_after TEXT,
  purge_wanted_since TEXT,
  purge_alerted INTEGER NOT NULL DEFAULT 0 CHECK (purge_alerted IN (0, 1)),
  purge_count INTEGER NOT NULL DEFAULT 0
);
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
