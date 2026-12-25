import type { LlmApi, LlmEffort, LlmRole, ModelPrice } from "./llm.ts"

export type { LlmApi, LlmEffort, LlmRole, ModelPrice }
export type ID = string
export type Confidentiality = "PUBLIC" | "PRIVATE"
export type SafetyReason = "always" | "workspace_network" | "server_network" | "credentials" | "connectors" | "private_data" | "earlier_access"
export type Integrity = "CLEAN" | "TAINTED"
export type Platform = "slack" | "discord" | "github"
export type Role = "system_admin" | "member"
export type Mode = "plan" | "execution"
export type Scope = "global" | `group:${string}` | `user:${string}`
export type Principal = { kind: "user" | "group"; id: ID }
export type ResourceKind = "data_source" | "credential" | "mcp_server"

export type User = {
  id: ID
  username: string
  role: Role
  disabled: boolean
  hasPassword: boolean | null
  passkeyCount: number | null
  externalIds: Partial<Record<Platform, string>>
  created: string
}

export type Passkey = { id: ID; userId: ID; device: string; created: string; lastUse: string | null }
export type EnrollCode = { id: ID; role: Role; createdBy: ID | null; expiresAt: string }
export type ConsoleSession = { id: ID; userId: ID; device: string; address: string; created: string; lastSeen: string; current: boolean }
export type Group = { id: ID; name: string; created: string; members: { userId: ID; isAdmin: boolean }[] }
export type CidrRule = { cidr: string; ports?: number[] }

export type Workspace = {
  id: ID
  name: string
  ownerKind: "user" | "group"
  ownerId: ID
  quotaMb: number
  egressAllowCidrs: CidrRule[]
  alwaysEnableSafetyChecks: boolean
  safetyReasons: SafetyReason[]
  approvalPolicy: "actor_or_admin" | "any_member"
  maxDailyUsd: number
  dailyUsd: number
  defaultSessionUsd: number | null
  defaultPlanTimeLimitMin: number | null
  defaultExecutionTimeLimitMin: number | null
  configInvalid: boolean
  configInvalidReason: string | null
  sshEnabled: boolean
  sshAllowInternalEgress: boolean
  webAllowInternalEgress: boolean
  serviceAllowInternalEgress: boolean
  customInstructions: string
  modelPresetId: ID | null
  webAppsOn: number
  publicWebApps: number
  servicesOn: number
  servicesDiskBytes: number
  created: string
  spentTodayUsd: number
  budgetAddableTodayUsd: number
  enabledDataSourceIds: ID[]
  enabledCredentialIds: ID[]
  enabledMcpServerIds: ID[]
  ineligibleIds: ID[]
}

export type EnvEntry = { key: string; value: string | null; secret: boolean }
export type HeaderEntry = { name: string; value: string | null; secret: boolean }
export type StorageDomain = { domain: string; cookies: number; origins: number }

export type Credential = {
  id: ID
  scope: Scope
  name: string
  createdBy: ID | null
  kind: "env" | "storage_state"
  description: string
  confidentiality: Confidentiality
  targetDomains: string[]
  env: EnvEntry[]
  storage: StorageDomain[]
  acl: Principal[]
  created: string
  updated: string
}

export type McpServer = {
  id: ID
  scope: Scope
  name: string
  createdBy: ID | null
  url: string
  headers: HeaderEntry[]
  confidentiality: Confidentiality
  integrity: Integrity
  description: string
  acl: Principal[]
  created: string
  updated: string
}

export const EVENT_TYPES = [
  "turn_completed",
  "plan_approval_needed",
  "credential_approval_needed",
  "mcp_approval_needed",
  "rollback_approval_needed",
  "schedule_approval_needed",
  "web_site_approval_needed",
  "service_approval_needed",
  "classifier_halted",
  "workspace_config_invalid",
  "resource_revoked",
  "credential_revoked",
  "session_completed",
  "session_failed",
  "budget_or_timeout_reached",
  "quota_exceeded",
  "web_site_crashed",
  "web_vm_stopped",
  "service_crashed",
  "service_vm_stopped",
  "service_update_failed",
  "schedule_check_failed",
  "schedule_check_error",
  "relay_problem",
  "web_site_relay_problem",
  "web_site_purge_failed",
  "web_address_problem",
] as const
export type EventType = (typeof EVENT_TYPES)[number]

export type Notification = {
  id: number
  workspaceId: ID | null
  userId: ID
  sessionId: ID | null
  eventType: EventType
  title: string
  consoleUrl: string
  read: boolean
  created: string
}

export type FileEntry = { name: string; type: "file" | "dir" | "symlink" | "other"; size: number; modified: string; hasGit: boolean }
export type FileListing = { path: string; hasGit: boolean; entries: FileEntry[]; truncated: boolean }
export type GitResult = { output: string; exitCode: number | null; truncated: boolean }
export type DiskUsage = {
  workspace: number
  cache: number
  uploads: number
  shell: number
  services: number
  shellHomes: { userId: ID; bytes: number }[]
  quotaBytes: number
}

export type Upload = {
  id: ID
  workspaceId: ID
  uploadedBy: ID | null
  filename: string
  mimeType: string
  sizeBytes: number
  piFlagged: boolean
  created: string
}

export type DnsZone = { zone: string; resolver: string }
export type NetworkSettings = { dnsResolvers: string[]; internalDnsZones: DnsZone[]; egressDenyCidrs: string[]; egressAllowCidrs: CidrRule[] }
export type ProviderInfo = {
  name: string
  kind: "llm" | "search" | "embedding"
  api: LlmApi | null
  baseUrl: string | null
  hasKey: boolean
  readPages: boolean
  options: Record<string, string>
  updated: string
}
export type ModelSettings = {
  provider: string
  model: string
  effort: LlmEffort | null
  reasoning: boolean | null
  maxTokens: number | null
  contextTokens: number | null
  usdPerMtok: ModelPrice | null
}
export type ModelPreset = {
  id: ID
  name: string
  description: string
  systemAdminsOnly: boolean
  needsSetup: boolean
  models: Record<LlmRole, ModelSettings | null>
}
export type ProviderModelOption = { id: string; contextTokens?: number; usdPerMtok?: ModelPrice; priceSource?: "provider" | "catalog" }
export type RelaySettings = { ssh: boolean; publicApps: boolean; sharedCertificate: boolean }
export type RelayAdvancedSettings = {
  directoryUrl: string
  directoryCaBundle: string | null
  spkiPin: string | null
  caBundle: string | null
  allowPrivateAddresses: boolean
}
export type RelayCertificate = {
  name: string
  validUntil: string | null
  sha256: string | null
  isOrdering: boolean
  error: string | null
  retryAt: string | null
}
export type OwnCertificate = RelayCertificate & { use: "console" | "all_apps" | "app"; siteId: ID | null }
export type RelayFeature = keyof RelaySettings | "appCertificates" | "customDomains"
export type RelayFeatureState = { isOffered: boolean | null; isUsed: boolean }
export type RelayPlan = {
  name: string | null
  maxApps: number | null
  publicApps: boolean
  customDomains: boolean
  maxCustomDomains: number | null
  graceUntil: string | null
  upgradeUrl: string | null
}
export type RelayUsage = { apps: { active: number; limit: number }; customDomains: { active: number; limit: number } }
export type RelayDnsTargets = { cnameTarget: string | null; ipv4: string[]; ipv6: string[]; acmeAccountUri: string | null; caaIdentities: string[] }
export type CaaRecord = { name: string; tag: "issue" | "issuewild"; value: string; authority: "server" | "relay" }
export type CaaRecords = { records: CaaRecord[]; unknownRelayAuthority: boolean }
export type RelayApp = {
  id: ID
  name: string
  workspaceId: ID
  workspaceName: string
  created: string
  visibility: WebVisibility
  address: string
  isServedByRelay: boolean
  rejected: SiteRejection | null
  edge: EdgeState | null
  customDomain: RoutedDomain | null
}
export type TermsOffer = { directoryUrl: string; name: string; termsUrl: string | null }
export type RelaySaved = { enabled: boolean; consoleUrl: string; webBaseDomain: string | null }
export type LeftSetting = { setting: "console.base_url" | "web.base_domain"; value: string | null; former?: string | null }
export type RelayView = {
  endpoint: string
  instanceId: string
  consoleHost: string
  webBaseDomain: string | null
  enabled: boolean
  restart: RelaySaved | null
  leftWhenOff: LeftSetting[]
  leavingSince: string | null
  connectedSince: string | null
  nodeId: string | null
  rttMs: number | null
  problem: string | null
  tunnelPublicKey: string
  settings: RelaySettings
  advanced: RelayAdvancedSettings
  features: Record<RelayFeature, RelayFeatureState>
  sshServerOn: boolean
  certificates: OwnCertificate[]
  apps: RelayApp[]
  appsOverLimit: RelayApp[]
  plan: RelayPlan
  usage: RelayUsage
  blocked: { addresses: { subdomain: string; reason: string }[]; domains: { domain: string; reason: string }[] }
  dnsTargets: RelayDnsTargets | null
  terms: TermsOffer | null
  carriesThisVisit: boolean
}
export type AdminSettings = {
  relay: RelayView | null
  network: NetworkSettings
  globalDailyUsd: number
  spentTodayUsd: number
  paused: boolean
  providers: ProviderInfo[]
}
export type Integration = { id: ID; name: string; platform: Platform; config: Record<string, string | null>; created: string; updated: string }

export type Limits = {
  maxPersonalWorkspacesPerUser: number
  defaultWorkspaceDailyUsd: number
  defaultSessionUsd: number
  defaultPlanTimeLimitMin: number
  defaultExecutionTimeLimitMin: number
  defaultQuotaMb: number
  maxUploadMb: number
  sshIdleMin: number
  minScheduleIntervalMin: number
  minCheckIntervalMin: number
  maxPersonalSkills: number
}

export type DataSourceKind = "slack" | "discord" | "github" | "push" | "workspace_logs"
export type DataSourceReindexMode = "lexical" | "embeddings" | "retry_failed" | "purge_embeddings"
export type DataSourceSearchState = "ready" | "backfilling" | "unloaded" | "lexical_only" | "degraded"
export type SearchDegradedReason = "paused" | "budget_cap" | "downloading_model" | "unavailable" | "rate_limited" | "timeout" | "backfilling"
export type DataSourceSearchStatus = {
  mode: "local" | "api" | "off"
  model: string | null
  provider: string | null
  endpointHost: string | null
  state: DataSourceSearchState
  reason: string | null
  note: string | null
  lexicalPendingDocs: number
  chunkingPendingDocs: number
  embeddedChunks: number
  pendingChunks: number
  failedChunks: number
  cacheBytes: number
  externalApiTarget: string | null
}
export type SearchScope = "all" | "workspace"
export type SearchTypes = "all" | "sessions" | "data_sources"
export type SearchMatchMode = "strict" | "partial" | "relaxed" | "like" | "semantic" | "hybrid" | "none"
export type SearchMatchSource = "lexical" | "semantic" | "hybrid" | "live_session"
export type SearchSessionHit = {
  sessionId: ID
  workspaceId: ID
  workspaceName: string
  title: string
  status: SessionStatus
  mode: Mode
  isScheduled: boolean
  activeBackgroundCount: number
  updated: string
  matchSource: SearchMatchSource
  snippet: string | null
}
export type SearchDocumentHit = {
  dataSourceId: ID
  dataSourceName: string
  dataSourceKind: DataSourceKind
  confidentiality: Confidentiality
  integrity: Integrity
  docId: string
  title: string
  author: string
  ts: string
  hitStartLine: number | null
  hitEndLine: number | null
  attachmentCount: number
  matchSource: SearchMatchSource
  snippet: string
}
export type SearchResult = {
  scope: SearchScope
  workspaceId: ID | null
  types: SearchTypes
  sessions: SearchSessionHit[]
  documents: SearchDocumentHit[]
  sessionsHasMore: boolean
  documentsHasMore: boolean
  matchMode: SearchMatchMode
  matchedTerms: string[]
  unmatchedTerms: string[]
  searchMode: "hybrid" | "lexical_only"
  degradedReason: SearchDegradedReason | null
  scanCapped: boolean
}
export type SearchDocument = {
  dataSourceId: ID
  dataSourceName: string
  dataSourceKind: DataSourceKind
  confidentiality: Confidentiality
  integrity: Integrity
  docId: string
  title: string
  author: string
  ts: string
  sourceUrl: string | null
  prettyPrintedJson: boolean
  startLine: number
  endLine: number
  totalLines: number
  hasMoreBefore: boolean
  hasMoreAfter: boolean
  truncatedByBytes: boolean
  lines: string[]
  attachments: { id: ID; filename: string; mimeType: string; sizeBytes: number }[]
  eligibleWorkspaces: { id: ID; name: string; ownerLabel: string }[]
  paused: boolean
}
export type DataSource = {
  id: ID
  name: string
  kind: DataSourceKind
  ownerWorkspaceId: ID | null
  integrationId: ID | null
  confidentiality: Confidentiality
  integrity: Integrity
  sourceConfig: string
  tokenHint: string | null
  lastSync: string | null
  syncError: string | null
  docCount: number
  acl: Principal[]
  created: string
}

export type TriggerMode = "mention" | "dm" | "all"
export type TriggerChannel = {
  id: ID
  name: string
  integrationId: ID
  platform: Platform
  externalChannelId: string
  confidentiality: Confidentiality
  integrity: Integrity
  triggerMode: TriggerMode
  workspaceId: ID | null
  acl: Principal[]
  created: string
}

export type NotificationChannel = {
  id: ID
  ownerKind: "user" | "workspace"
  ownerId: ID
  kind: "slack_dm" | "discord_dm" | "webhook"
  integrationId: ID | null
  label: string
  urlHost: string | null
  events: string[]
  enabled: boolean
}

export type SessionStatus = "queued" | "running" | "awaiting_approval" | "classifier_halted" | "waiting" | "done" | "failed" | "aborted"

export type Session = {
  id: ID
  workspaceId: ID
  initiatorUserId: ID | null
  currentActorUserId: ID | null
  triggerChannelId: ID | null
  scheduleId: ID | null
  isScheduled: boolean
  entryMode: "plan" | "direct_execution"
  mode: Mode
  status: SessionStatus
  title: string
  workspaceRead: boolean
  approvedPlanMd: string | null
  approvedCredentialIds: ID[]
  approvedMcpServerIds: ID[]
  budgetUsd: number
  usageUsd: number
  ownTimeLimitMin: number | null
  timeLimitMin: number
  activeRuntimeS: number
  runStarted: string | null
  error: string | null
  created: string
  updated: string
  closed: string | null
  queueReason: string | null
  vmWarm: boolean
  clean: boolean
  schedulePrompt: string | null
  cwd: string
  safety: "on" | "off" | "web_restricted"
  safetyReasons: SafetyReason[]
  activeSubagents: number
  reportAt: string | null
}

export type EventKind =
  | "user_msg"
  | "trigger_msg"
  | "workspace_context_snapshot"
  | "skill_invocation"
  | "assistant_msg"
  | "tool_call"
  | "tool_result"
  | "classifier_decision"
  | "mode_transition"
  | "system_notice"
  | "context_compaction"

export type EventPayload = {
  text?: string
  userId?: ID
  attachmentIds?: ID[]
  sourceChannelId?: ID
  confidentiality?: Confidentiality
  integrity?: Integrity
  piFlagged?: boolean
  callId?: string
  name?: string
  args?: Record<string, unknown>
  output?: string
  isError?: boolean
  synthetic?: boolean
  refused?: boolean
  invalid?: boolean
  image?: { blobId: string; mimeType: string }
  from?: Mode
  to?: Mode
  phaseReset?: boolean
  reason?: string
  summary?: string
  trigger?: "auto" | "manual"
  gate?: "A" | "B" | "C"
  stage?: 1 | 2
  allowed?: boolean
  reasoning?: string
  warnings?: number
  override?: "allow_once"
  followUpOf?: ID
  forModel?: string
  limit?: "budget_usd"
  check?: CheckNotice
  injectedInstructions?: InstructionFile[]
  snapshot?: ContextSnapshot
  skill?: SkillInvocation
  subtype?: "schedule_check_output" | "subagent_results"
  runIds?: ID[]
}

export const SUBAGENT_AGENTS = ["explore", "general"] as const
export type SubagentAgent = (typeof SUBAGENT_AGENTS)[number]
export type SubagentStatus = "running" | "completed" | "max_turns_reached" | "cancelled" | "interrupted" | "halted" | "failed" | "aborted"
export type SubagentEventKind = "task_prompt" | "assistant_msg" | "tool_call" | "tool_result" | "classifier_decision" | "system_notice"
export type SubagentEvent = { seq: number; invocation: number; mode: Mode; kind: SubagentEventKind; payload: EventPayload; usd: number; created: string }

export type SubagentRun = {
  id: ID
  actorUserId: ID | null
  batchId: string
  executionMode: "foreground" | "background"
  mode: Mode
  agentName: SubagentAgent
  description: string
  prompt: string
  cwd: string
  modelTier: "inherit" | "fast"
  status: SubagentStatus
  error: string | null
  deliveredAt: string | null
  turnsUsed: number
  resumeCount: number
  usageUsd: number
  piFlagged: boolean
  browser: boolean
  summary: string
  created: string
  started: string
  finished: string | null
  activeTool: { name: string; args: unknown } | null
}

export type InstructionFile = {
  path: string
  canonicalPath: string
  sha256: string
  bytes: number
  content?: string
  truncated?: boolean
  truncatedByBudget?: boolean
}

export type SkillSource = "personal" | "workspace"

export type CatalogSkill = { source: SkillSource; name: string; description: string; path?: string }

export type ContextSnapshot = {
  actorUserId: ID | null
  handoff?: boolean
  cwd: string
  cwdMissing?: boolean
  userInstructions: string
  workspaceInstructions: string
  instructions: InstructionFile[]
  seen: { canonicalPath: string; sha256: string }[]
  index: string[]
  skills: CatalogSkill[]
  skillsOmitted: number
}

export type SkillInvocation = {
  source: SkillSource
  name: string
  handle: string
  path?: string
  dir?: string
  args: string
  argsTruncated?: boolean
  bodyMd: string
}

export type DiscoveredSkill = {
  source: SkillSource
  name: string
  scope: string
  handle: string
  prefixedHandle: string
  description: string
  argumentHint: string
  path: string | null
  userInvocable: boolean
  modelInvocable: boolean
}

export type WorkspaceFolder = { path: string; git: boolean }

export type SkillProblem = { path: string; problem: string; name?: string; scope?: string }

export type WorkspaceSkills = {
  cwd: string
  cwdMissing: boolean
  instructions: { path: string; bytes: number }[]
  otherInstructions: string[]
  skills: DiscoveredSkill[]
  problems: SkillProblem[]
  laterInstructions?: string[]
}

export type PersonalSkill = {
  id: ID
  name: string
  description: string
  bodyMd: string
  disableModelInvocation: boolean
  userInvocable: boolean
  argumentHint: string
  updated: string
}

export type PersonalSkillSummary = Omit<PersonalSkill, "bodyMd">

export type Library = { customInstructions: string; skills: PersonalSkillSummary[] }

export type CheckNotice = { scheduleId: ID; scheduleName: string; checkKind: CheckedKind; result: string; durationMs: number }

export type SessionEvent = {
  seq: number
  mode: Mode
  kind: EventKind
  payload: EventPayload
  tokensIn: number
  tokensOut: number
  usd: number
  created: string
}

export type SessionAccess = {
  kind: "data_source" | "web" | "web_logs" | "service_logs" | "trigger_channel" | "rollback" | "upload" | "browser" | "mcp" | "schedule_check" | "schedule_logs"
  ref: string
  label: string
  confidentiality: Confidentiality
  integrity: Integrity
  piFlagged: boolean
  firstSeen: string
}

export const APPROVAL_KINDS = [
  "plan_to_execution",
  "add_credential",
  "add_mcp_server",
  "schedule_register",
  "schedule_update",
  "web_site_register",
  "web_site_update",
  "service_register",
  "service_update",
  "rollback_to_plan",
  "classifier_override",
] as const
export type ApprovalKind = (typeof APPROVAL_KINDS)[number]

export type ApprovalPayload = {
  callId?: string
  planMd?: string
  credentialIds?: ID[]
  mcpServerIds?: ID[]
  credentialId?: ID
  mcpServerId?: ID
  reason?: string
  toolName?: string
  args?: unknown
  review?: ApprovalReview
  schedule?: ScheduleProposal
  site?: WebSiteProposal
  service?: ServiceProposal
}

export type ApprovalReview = { warnings: { issue: string; quote: string }[]; taintedOrigin: boolean }
export type Settings<Spec> = Spec & { enabled: boolean }
export type ChangeTarget<Spec> = { id: ID; revision: number; before?: Settings<Spec> }
type Proposal<Spec> = Spec & { fromMode: Mode; enabled?: boolean; target?: ChangeTarget<Spec> }
export type ScheduleProposal = Proposal<ScheduleSpec> & { upcoming: string[] }
export type WebSiteProposal = Proposal<WebSiteSpec>
export type ServiceProposal = Proposal<ServiceSpec>

export type RequestedItem = {
  id: ID
  kind: "credential" | "mcp_server" | "web_site" | "data_source" | "volume"
  name: string
  description: string
  detail: string
  credentialKind?: Credential["kind"]
  integrity?: Integrity
}

export type ReadSources = {
  accesses: SessionAccess[]
  workspaceFiles: boolean
  autoLoaded: { files: string[]; listed: string[]; skills: number }
}

export type ApprovalEdits = {
  planMd?: string
  prompt?: string
  credentialIds?: ID[]
  mcpServerIds?: ID[]
  schedule?: (keyof Settings<ScheduleSpec>)[]
  site?: (keyof Settings<WebSiteSpec>)[]
  service?: (keyof Settings<ServiceSpec>)[]
}

export type ApprovalRecord = {
  items: RequestedItem[]
  edits: ApprovalEdits
  read?: ReadSources
  schedule?: Settings<ScheduleSpec>
  site?: WebSiteSpec & { enabled?: boolean }
  siteOff?: boolean
  webDomain?: string
  service?: ServiceSpec & { enabled?: boolean }
  cancelled?: { error: string | null; sessionEnded: boolean; userId?: ID; itemId?: ID }
  incomplete?: boolean
}

export type Approval = {
  id: ID
  kind: ApprovalKind
  sessionId: ID
  workspaceId: ID
  requestedBy: ID | null
  payload: ApprovalPayload
  status: "pending" | "approved" | "rejected" | "voided"
  decidedBy: ID | null
  reason: string | null
  created: string
  decidedAt: string | null
  canDecide: boolean
  canApprove: boolean
  usernames: Record<ID, string>
  record: ApprovalRecord | null
}

export const REQUEST_OUTCOMES = ["approved", "changes_requested", "rejected", "cancelled"] as const
export type RequestOutcome = (typeof REQUEST_OUTCOMES)[number]
export type PastRequest = {
  id: ID
  sessionId: ID
  sessionTitle: string
  workspaceId: ID
  workspaceName: string
  outcome: RequestOutcome
  title: string
  outcomeText: string
  summary: string
  decidedBy: string | null
  closedAt: string
}
export type PastRequests = { requests: PastRequest[]; matching: number; total: number; deciders: Pick<User, "id" | "username">[] }
export type PastRequestDetail = { request: PastRequest; approval: Approval; isScheduled: boolean }

export type ScheduleMode = Mode | "script"
export type CheckKind = "none" | "command" | "http" | "web_site" | "data_source"
export type CheckedKind = Exclude<CheckKind, "none">
export type RetriggerPolicy = "cooldown" | "on_transition"
export const CHECK_STATUSES = [
  "ok",
  "failed",
  "triggered",
  "suppressed_threshold",
  "suppressed_overlap",
  "suppressed_transition",
  "suppressed_cooldown",
  "suppressed_daily_cap",
  "suppressed_paused",
  "suppressed_budget",
  "suppressed_config_invalid",
  "skipped_vm_busy",
  "skipped_quota",
  "skipped_disk_low",
  "check_error",
] as const
export type CheckStatus = (typeof CHECK_STATUSES)[number]

export type CheckConfig = {
  url?: string
  method?: "GET" | "HEAD"
  path?: string
  expectStatus?: [number, number]
  expectSubstring?: string
  failSubstring?: string
  query?: string
}

export type ScheduleSpec = {
  name: string
  mode: ScheduleMode
  prompt: string
  credentialIds: ID[]
  mcpServerIds: ID[]
  rrule: string
  dtstart: string
  tzid: string
  maxRuntimeMin: number
  checkKind: CheckKind
  checkCommand: string
  checkCwd: string
  checkTimeoutS: number
  checkCredentialIds: ID[]
  checkConfig: CheckConfig | null
  checkWebSiteId: ID | null
  checkDataSourceId: ID | null
  triggerAfterFailures: number
  cooldownMin: number
  retriggerPolicy: RetriggerPolicy
  maxTriggersPerDay: number
}

export type Schedule = ScheduleSpec & {
  id: ID
  workspaceId: ID
  createdByUserId: ID | null
  enabled: boolean
  revision: number
  activeSessionId: ID | null
  lastFireAt: string | null
  lastSkip: { at: string; reason: string } | null
  upcoming: string[]
  consecutiveFailures: number
  consecutiveCheckErrors: number
  lastCheckAt: string | null
  lastCheckStatus: CheckStatus | null
  lastTriggerAt: string | null
  triggersToday: number
  lastError: string | null
}

export type ScheduleCheckRun = {
  id: number
  scheduleId: ID
  checkKind: CheckedKind
  mode: ScheduleMode
  status: CheckStatus
  repeatCount: number
  lastSeenAt: string
  exitCode: number | null
  signal: string | null
  error: string | null
  durationMs: number
  manual: boolean
  dryRun: boolean
  confidentiality: Confidentiality
  output: string
  triggeredSessionId: ID | null
  created: string
}

export type CheckSandbox = {
  workspaceId: ID
  status: "starting" | "running" | "draining"
  since: string
  lastUsedAt: string
  runningChecks: number
  scheduleIds: ID[]
}

export type PendingMessage = { id: ID; userId: ID; text: string; attachmentIds: ID[]; created: string; returned: boolean }

export type SessionContext = {
  snapshot: ContextSnapshot | null
  invoked: { source: SkillSource; handle: string; path?: string }[]
  attached: string[]
  toolReads: boolean
}

export type SessionDetail = {
  session: Session
  events: SessionEvent[]
  hasMore: boolean
  accesses: SessionAccess[]
  approvals: Approval[]
  pendingMessages: PendingMessage[]
  context: SessionContext
  subagentRuns: SubagentRun[]
}

export const MAX_SSH_KEYS = 25
export const MAX_SESSION_TITLE = 80
export const MAX_TIME_LIMIT_MIN = 24 * 60
export const FRESH_SIGN_IN_MIN = 10

export type SshKey = { id: ID; userId: ID; name: string; type: string; fingerprint: string; created: string; lastUse: string | null }
export type SshServer = {
  direct: { host: string; port: number } | null
  relay: { host: string; privateAuthority: boolean } | null
  hostKeyFingerprint: string | null
}
export type ShellConnection = { id: number; keyName: string; address: string; since: string }
export type ShellSandbox = {
  workspaceId: ID
  userId: ID
  state: "starting" | "connected" | "idle"
  keyIds: ID[]
  connections: ShellConnection[]
  stopsAt: string | null
}

export type WebVisibility = "private" | "public"

export const CACHE_MODES = ["static_assets", "respect_origin", "bypass"] as const
export type CacheMode = (typeof CACHE_MODES)[number]
export const SITE_REJECTIONS = [
  "invalid_host",
  "duplicate_host",
  "web_hosting_disabled",
  "blocked_sni",
  "public_requires_verification",
  "quota_exceeded",
] as const
export type SiteRejection = (typeof SITE_REJECTIONS)[number]
export const EDGE_STATUSES = ["provisioning_tls", "active"] as const
export type EdgeStatus = (typeof EDGE_STATUSES)[number]
export const RELAY_DOMAIN_STATUSES = ["pending_dns", "provisioning_tls", "active", "paused_quota", "blocked", "error"] as const
export type CustomDomainStatus = (typeof RELAY_DOMAIN_STATUSES)[number] | "paused_disabled" | "paused_private" | "paused_manually"
export const WWW_STATUSES = ["disabled", "pending_dns", "provisioning_tls", "active", "error"] as const
export type WwwStatus = (typeof WWW_STATUSES)[number]
export const DOMAIN_ERRORS = [
  "dns_txt_missing",
  "dns_target_mismatch",
  "dns_mixed_ips",
  "domain_in_use",
  "domain_reclaimed",
  "caa_forbidden",
  "acme_failed",
  "acme_rate_limited",
  "txt_expiring",
  "blocked_domain",
  "custom_domains_disabled",
  "quota_exceeded",
  "invalid_domain",
  "duplicate_domain",
  "private_site_disallowed",
] as const
export type DomainError = (typeof DOMAIN_ERRORS)[number]

export type EdgeState = {
  status: EdgeStatus
  error: DomainError | null
  message: string | null
  certNotAfter: string | null
}
export type ObservedDns = { cname: string | null; a: string[]; aaaa: string[]; unexpectedIps: string[]; caaWarning: string | null }
export type RoutedDomain = {
  domain: string
  unicodeDomain: string
  wwwRedirect: boolean
  status: CustomDomainStatus
  wwwStatus: WwwStatus
  error: DomainError | null
  wwwError: DomainError | null
  message: string | null
  certNotAfter: string | null
  checkedAt: string | null
}
export type DomainRecords = RelayDnsTargets & { txt: { name: string; value: string } }
export type CloudflareRecord = { type: string; name: string; content: string; proxied: boolean }
export type CloudflarePlan = { zoneName: string; keep: CloudflareRecord[]; remove: CloudflareRecord[]; create: CloudflareRecord[]; hash: string }
export type CloudflareApplied = { plan: CloudflarePlan; checkProblem: string | null }
export type CustomDomain = RoutedDomain & {
  observed: (ObservedDns & { txtMatched: boolean }) | null
  observedWww: ObservedDns | null
  dns: DomainRecords
}
export type SiteRelay = {
  rejected: SiteRejection | null
  edge: EdgeState | null
  certificate: RelayCertificate | null
  customDomain: CustomDomain | null
}

export type WebSiteSpec = {
  name: string
  subdomain: string
  command: string
  port: number
  cwd: string
  visibility: WebVisibility
  credentialIds: ID[]
  cacheMode?: CacheMode
}
export type SiteProcess = { state: "starting" | "running" | "restarting" | "crash_loop"; exitCode: number | null; signal: string | null }
export type WebSite = WebSiteSpec & {
  cacheMode: CacheMode
  id: ID
  workspaceId: ID
  createdBy: ID | null
  enabled: boolean
  lastError: string | null
  url: string | null
  customAddress: { domain: string; unicodeDomain: string } | null
  process: SiteProcess | null
  relay: SiteRelay | null
  created: string
  updated: string
}
export type WebSandbox = {
  workspaceId: ID
  status: "starting" | "running" | "stopped"
  error: string | null
  since: string
  apps: { name: string; visibility: WebVisibility }[]
}
export type HostingRelay = {
  isOn: boolean
  isConnected: boolean
  servesPublicApps: boolean
  servesCustomDomains: boolean
  plan: RelayPlan
  usage: RelayUsage
  elsewhere: { apps: number; customDomains: number }
}
export type WebHosting = {
  baseDomain: string | null
  maxSitesPerWorkspace: number
  maxSandboxes: number
  cpus: number
  memMb: number
  relay: HostingRelay | null
}
export type SiteLogLine = { seq: number; at: string; stream: "out" | "err"; text: string }
export type SiteLogs = { lines: SiteLogLine[]; next: number }

export type ServiceMount = { volumeId: ID | null; newName: string; mountPath: string; readOnly: boolean }
export type EnvVar = { key: string; value: string }
export type ServiceSpec = {
  name: string
  image: string
  entrypoint: string
  command: string
  ports: number[]
  env: EnvVar[]
  credentialIds: ID[]
  registryCredentialId: ID | null
  healthcheck: string
  memoryMb: number | null
  stopGraceS: number
  mounts: ServiceMount[]
}
export type ServiceProcess = { state: "starting" | "updating" | "running" | "crash_loop"; exitCode: number | null }
export type ServiceError = "credential_revoked" | "image_pull_failed" | "disk_reset"
export type ServiceRestart = { process: ServiceProcess | null; lastError: ServiceError | null }
export type ContainerService = ServiceSpec & {
  id: ID
  workspaceId: ID
  createdBy: ID | null
  enabled: boolean
  resolvedDigest: string | null
  lastError: ServiceError | null
  process: ServiceProcess | null
  created: string
  updated: string
}
export type ServiceVolume = {
  id: ID
  workspaceId: ID
  name: string
  lastServiceName: string | null
  createdBy: ID | null
  sizeBytes: number | null
  created: string
  updated: string
}
export type ServiceSandbox = {
  workspaceId: ID
  status: "starting" | "running" | "stopped" | "maintenance"
  error: string | null
  since: string
  services: string[]
}
export type ServiceSettings = {
  enabled: boolean
  maxServicesPerWorkspace: number
  maxVolumesPerWorkspace: number
  allowedRegistries: string[] | null
  maxSandboxes: number
  cpus: number
  memMb: number
  temporaryContainers: boolean
}
export type ImageCacheStatus = { on: boolean; bytes: number; maxBytes: number }

export type LoginVm = { id: ID; targetScope: Scope; targetCredentialId: ID | null; workspaceId: ID | null; expiresAt: string }
export type LoginVmPreview = { domains: StorageDomain[]; captured: StorageDomain[] }

export type Snapshot = {
  consoleUrl: string
  me: User
  users: User[]
  passkeys: Passkey[]
  consoleSessions: ConsoleSession[]
  enrollCodes: EnrollCode[]
  groups: Group[]
  workspaces: Workspace[]
  credentials: Credential[]
  mcpServers: McpServer[]
  dataSources: DataSource[]
  integrations: Integration[]
  triggerChannels: TriggerChannel[]
  notificationChannels: NotificationChannel[]
  notifications: Notification[]
  uploads: Upload[]
  sessions: Session[]
  approvals: Approval[]
  schedules: Schedule[]
  loginVms: LoginVm[]
  sshKeys: SshKey[]
  library: Library
  ssh: SshServer | null
  shells: ShellSandbox[]
  webHosting: WebHosting
  webSites: WebSite[]
  webSandboxes: WebSandbox[]
  checkSandboxes: CheckSandbox[]
  serviceSettings: ServiceSettings
  services: ContainerService[]
  serviceVolumes: ServiceVolume[]
  serviceSandboxes: ServiceSandbox[]
  limits: Limits
  serverBlock: "paused" | "global_daily_usd" | null
  modelPresets: ModelPreset[]
  defaultModelPreset: ID
  admin: AdminSettings | null
}

export type ApiErrorBody = { error: { code: string; message: string; details?: unknown } }
