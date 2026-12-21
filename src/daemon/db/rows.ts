import type {
  ApprovalKind,
  CacheMode,
  CheckKind,
  CheckStatus,
  Confidentiality,
  CustomDomainStatus,
  DomainError,
  EdgeStatus,
  Integrity,
  Mode,
  RetriggerPolicy,
  Role,
  ScheduleMode,
  ServiceError,
  SessionStatus,
  SiteRejection,
  SubagentStatus,
  WwwStatus,
} from "../../shared/model.ts"

export type { ApprovalKind, SessionStatus }

export type UserRow = {
  id: string
  username: string
  password_hash: string | null
  role: Role
  disabled: number
  created: string
  custom_instructions: string
}

export type UserSkillRow = {
  id: string
  user_id: string
  name: string
  description: string
  body_md: string
  disable_model_invocation: number
  user_invocable: number
  argument_hint: string
  created: string
  updated: string
}

export type WorkspaceRow = {
  id: string
  name: string
  owner_kind: "user" | "group"
  owner_id: string
  fs_path: string
  quota_mb: number
  egress_allow_cidrs: string
  always_enable_safety_checks: number
  approval_policy: "actor_or_admin" | "any_member"
  max_daily_usd: number
  daily_usd: number
  default_session_usd: number | null
  config_invalid: number
  config_invalid_reason: string | null
  ssh_enabled: number
  ssh_allow_internal_egress: number
  web_allow_internal_egress: number
  created: string
  model_preset_id: string | null
  default_plan_time_limit_min: number | null
  default_execution_time_limit_min: number | null
  custom_instructions: string
  service_allow_internal_egress: number
}

export type WebSiteRow = {
  id: string
  workspace_id: string
  created_by_user_id: string | null
  name: string
  subdomain: string
  command: string
  port: number
  cwd: string
  visibility: "private" | "public"
  credential_ids: string
  enabled: number
  last_error: string | null
  created: string
  updated: string
  cache_mode: CacheMode
  sign_in_epoch: number
  revision: number
}

export type RelayEnrollmentRow = {
  public_key: string
  encrypted_private_key: Buffer
  status: "pending" | "enrolled" | "leaving"
  endpoint: string
  token_id: string | null
  encrypted_login: Buffer | null
  instance_id: string | null
  console_host: string | null
  web_base_domain: string | null
  policy: string
  joined: number
  leaving_since: string | null
}

export type RelayAcmeAccountRow = {
  directory_url: string
  encrypted_private_key: Buffer
  account_url: string | null
  terms_accepted: string | null
}

export type RelayCertificateRow = {
  name: string
  directory_url: string
  encrypted_private_key: Buffer
  chain: string
  not_before: string
  not_after: string
}

export type RelayAcmeOrderRow = {
  id: number
  name: string
  directory_url: string
  started: string
  failures: number
  retry_at: string
  held_until: string | null
  error: string | null
  order_url: string | null
  encrypted_private_key: Buffer | null
}

export type RelayDns01RecordRow = { target: "web_base" | "console"; txt_value: string; created: string }

export type RelaySiteRow = {
  site_id: string
  rejection: SiteRejection | null
  edge_status: EdgeStatus | null
  edge_error: DomainError | null
  edge_message: string | null
  edge_cert_not_after: string | null
  purge_wanted_since: string | null
  purge_alerted: number
  purge_count: number
}

export type RelayDomainRow = {
  site_id: string
  domain: string
  www_redirect: number
  status: CustomDomainStatus
  www_status: WwwStatus
  error: DomainError | null
  www_error: DomainError | null
  message: string | null
  cert_not_after: string | null
  observed: string | null
  observed_www: string | null
  checked_at: string | null
}

export type ServiceRow = {
  id: string
  workspace_id: string
  created_by_user_id: string | null
  name: string
  image: string
  resolved_digest: string | null
  entrypoint: string | null
  command: string | null
  ports: string
  env_vars: string
  credential_ids: string
  registry_credential_id: string | null
  healthcheck_cmd: string | null
  memory_mb: number | null
  stop_grace_s: number
  enabled: number
  revision: number
  last_error: ServiceError | null
  created: string
  updated: string
}

export type VolumeRow = {
  id: string
  workspace_id: string
  name: string
  status: "active" | "deleting"
  last_service_name: string | null
  created_by_user_id: string | null
  created: string
  updated: string
}

export type ServiceVolumeRow = { service_id: string; workspace_id: string; volume_id: string; mount_path: string; read_only: number }

export type CredentialRow = {
  id: string
  scope: string
  name: string
  created_by_user_id: string | null
  kind: "env" | "storage_state"
  description: string
  confidentiality: Confidentiality
  target_domains: string
  encrypted_blob: Buffer
  created: string
  updated: string
}

export type McpServerRow = {
  id: string
  scope: string
  name: string
  created_by_user_id: string | null
  url: string
  encrypted_headers: Buffer
  confidentiality: Confidentiality
  integrity: Integrity
  description: string
  created: string
  updated: string
}

export type SessionRow = {
  id: string
  workspace_id: string
  initiator_user_id: string | null
  current_actor_user_id: string | null
  trigger_channel_id: string | null
  trigger_thread_ref: string | null
  schedule_id: string | null
  is_scheduled: number
  schedule_prompt: string | null
  entry_mode: "plan" | "direct_execution"
  mode: Mode
  status: SessionStatus
  title: string
  workspace_read: number
  approved_plan_md: string | null
  approved_credential_ids: string
  approved_mcp_server_ids: string
  classifier_consecutive_denies: number
  classifier_total_denies: number
  classifier_deny_cap: number
  scrub_sources: string
  budget_usd: number
  usage_usd: number
  max_runtime_min: number | null
  active_runtime_s: number
  error: string | null
  created: string
  updated: string
  closed: string | null
  cwd: string
}

export type ApprovalRow = {
  id: string
  kind: ApprovalKind
  session_id: string
  requested_by_user_id: string | null
  payload: string
  status: "pending" | "approved" | "rejected" | "voided"
  decided_by_user_id: string | null
  reason: string | null
  created: string
  decided_at: string | null
  record: string | null
}

export type ScheduleRow = {
  id: string
  workspace_id: string
  created_by_user_id: string | null
  name: string
  mode: ScheduleMode
  prompt: string | null
  credential_ids: string
  mcp_server_ids: string
  check_kind: CheckKind
  check_command: string | null
  check_cwd: string
  check_timeout_s: number
  check_credential_ids: string
  check_config: string | null
  check_web_site_id: string | null
  check_data_source_id: string | null
  check_cursor: string | null
  trigger_after_failures: number
  cooldown_min: number
  retrigger_policy: RetriggerPolicy
  max_triggers_per_day: number
  rrule: string
  dtstart: string
  tzid: string
  max_runtime_min: number
  enabled: number
  revision: number
  active_session_id: string | null
  next_fire_at: string
  last_fire_at: string | null
  last_skip_at: string | null
  last_skip_reason: string | null
  consecutive_failures: number
  consecutive_check_errors: number
  triggered_since_ok: number
  last_check_at: string | null
  last_check_status: CheckStatus | null
  last_trigger_at: string | null
  triggers_today_day: string | null
  triggers_today_count: number
  last_error: string | null
  created: string
}

export type ScheduleCheckRunRow = {
  id: number
  schedule_id: string
  workspace_id: string
  check_kind: Exclude<CheckKind, "none">
  mode: ScheduleRow["mode"]
  status: CheckStatus
  repeat_count: number
  last_seen_at: string
  exit_code: number | null
  signal: string | null
  error: string | null
  duration_ms: number
  manual: number
  dry_run: number
  confidentiality: Confidentiality
  output: string
  triggered_session_id: string | null
  created: string
}

export type SshKeyRow = { id: string; user_id: string; name: string; public_key: string; fingerprint: string; created: string; last_use: string | null }

export type PendingMessageRow = { id: string; session_id: string; user_id: string; text: string; attachment_ids: string; returned: number; created: string }
export type SubagentRunRow = {
  id: string
  session_id: string
  workspace_id: string
  actor_user_id: string | null
  created_parent_event_seq: number
  last_parent_tool_call_id: string
  execution_mode: "foreground" | "background"
  mode: "plan" | "execution"
  agent_name: "explore" | "general"
  description: string
  prompt: string
  cwd: string
  model_tier: "inherit" | "fast"
  browser: number
  status: SubagentStatus
  error: string | null
  delivered_at: string | null
  turns_used: number
  resume_count: number
  classifier_consecutive_denies: number
  usage_usd: number
  pi_flagged: number
  summary: string
  created: string
  started: string
  updated: string
  finished: string | null
}
