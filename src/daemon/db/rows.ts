import type { ApprovalKind, Confidentiality, Integrity, Mode, Role, SessionStatus } from "../../shared/model.ts"

export type { ApprovalKind, SessionStatus }

export type UserRow = {
  id: string
  username: string
  password_hash: string | null
  role: Role
  disabled: number
  created: string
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
}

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
}

export type ScheduleRow = {
  id: string
  workspace_id: string
  created_by_user_id: string | null
  name: string
  mode: Mode
  prompt: string
  credential_ids: string
  mcp_server_ids: string
  rrule: string
  dtstart: string
  tzid: string
  max_runtime_min: number
  enabled: number
  active_session_id: string | null
  next_fire_at: string
  last_fire_at: string | null
  created: string
  last_skip_at: string | null
  last_skip_reason: string | null
}

export type SshKeyRow = { id: string; user_id: string; name: string; public_key: string; fingerprint: string; created: string; last_use: string | null }

export type PendingMessageRow = { id: string; session_id: string; user_id: string; text: string; attachment_ids: string; returned: number; created: string }
