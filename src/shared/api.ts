import { z } from "zod"

import { hasControlChar, LLM_APIS, LLM_EFFORTS, MAX_MODEL_PRICE, parseBaseUrl } from "./llm.ts"
import { APPROVAL_KINDS, CACHE_MODES, MAX_SESSION_TITLE, MAX_TIME_LIMIT_MIN, REQUEST_OUTCOMES } from "./model.ts"
import { DEFAULT_STOP_GRACE_S } from "./services.ts"

const principal = z.object({ kind: z.enum(["user", "group"]), id: z.string().min(1) })
const scope = z.custom<"global" | `group:${string}` | `user:${string}`>(
  (v) => typeof v === "string" && /^(global|group:.+|user:.+)$/.test(v),
  "scope must be global, group:<id> or user:<id>.",
)
const confidentiality = z.enum(["PUBLIC", "PRIVATE"])
const role = z.enum(["system_admin", "member"])
const passkeyResponse = z.custom<any>(
  (v) => typeof v === "object" && v !== null && typeof (v as { id?: unknown }).id === "string",
  "The passkey response is missing or malformed.",
)

const password = z.string().max(1024)

export const loginBody = z.object({ username: z.string().min(1).max(256), password: password.min(1) })
export const enrollOptionsBody = z.object({ code: z.string().min(1), username: z.string().min(1) })
export const enrollBody = z.object({
  code: z.string().min(1),
  username: z.string().min(1),
  password: password.optional(),
  passkey: z.object({ ceremonyId: z.string().max(1024), response: passkeyResponse }).optional(),
})
export const passkeyLoginBody = z.object({ ceremonyId: z.string().max(1024), response: passkeyResponse })
export const addPasskeyBody = z.object({ ceremonyId: z.string().max(1024), response: passkeyResponse, device: z.string().max(64).default("") })
export const renamePasskeyBody = z.object({ device: z.string().min(1).max(64) })
export const passwordBody = z.object({ current: password.optional(), next: password })
export const removePasswordBody = z.object({ current: password })

export const notificationsReadBody = z.object({ ids: z.array(z.number().int()).optional(), sessionId: z.string().optional(), read: z.boolean().default(true) })

export const userPatchBody = z.object({ role: role.optional(), disabled: z.boolean().optional() })
export const externalIdBody = z.object({ externalId: z.string().max(200).nullable() })
export const inviteBody = z.object({ role: role.default("member"), days: z.number().int().min(1).max(30).default(7) })
export const groupBody = z.object({ name: z.string() })
export const groupMemberBody = z.object({ isAdmin: z.boolean() })

const port = z.number().refine((n) => Number.isInteger(n) && n >= 1 && n <= 65535, "Ports must be whole numbers from 1 to 65535.")
const cidrRules = z.array(z.object({ cidr: z.string(), ports: z.array(port).optional() }))

export const workspaceBody = z.object({
  name: z.string(),
  ownerKind: z.enum(["user", "group"]),
  ownerId: z.string().min(1),
  modelPresetId: z.string().min(1).max(64).nullable().optional(),
})
export const workspacePatchBody = z.object({
  name: z.string().optional(),
  alwaysEnableSafetyChecks: z.boolean().optional(),
  approvalPolicy: z.enum(["actor_or_admin", "any_member"]).optional(),
  dailyUsd: z.number().optional(),
  defaultSessionUsd: z.number().nullable().optional(),
  defaultPlanTimeLimitMin: z.number().nullable().optional(),
  defaultExecutionTimeLimitMin: z.number().nullable().optional(),
  quotaMb: z.number().optional(),
  maxDailyUsd: z.number().optional(),
  egressAllowCidrs: cidrRules.optional(),
  sshEnabled: z.boolean().optional(),
  sshAllowInternalEgress: z.boolean().optional(),
  webAllowInternalEgress: z.boolean().optional(),
  serviceAllowInternalEgress: z.boolean().optional(),
  customInstructions: z
    .string()
    .max(64 * 1024)
    .optional(),
})
export const sshKeyBody = z.object({ name: z.string().max(200).default(""), publicKey: z.string().max(16384) })
export const resetShellHomeBody = z.object({ userId: z.string().optional() })
export const webSiteSpec = z.object({
  name: z.string().trim().max(64),
  subdomain: z.string().trim().toLowerCase().max(63).default(""),
  command: z.string().max(8192),
  port: z.number().int(),
  cwd: z.string().trim().max(1024).default("."),
  visibility: z.enum(["private", "public"]).default("private"),
  credentialIds: z.array(z.string().max(64)).max(32).default([]),
  cacheMode: z.enum(CACHE_MODES).optional(),
})
const swapSiteId = z.string().max(64).optional()
export const webSiteBody = webSiteSpec.extend({ enabled: z.boolean().default(true), swapSiteId })
export const webSiteEnabledBody = z.object({ enabled: z.boolean(), swapSiteId })
export const serviceSpec = z.object({
  name: z.string().max(200),
  image: z.string().max(1024),
  entrypoint: z.string().max(8192).default(""),
  command: z.string().max(16384).default(""),
  ports: z.array(z.number()).max(64).default([]),
  env: z
    .array(z.object({ key: z.string().max(256), value: z.string().max(16384) }))
    .max(256)
    .default([]),
  credentialIds: z.array(z.string().max(64)).max(32).default([]),
  registryCredentialId: z.string().max(64).nullable().default(null),
  healthcheck: z.string().max(4096).default(""),
  memoryMb: z.number().nullable().default(null),
  stopGraceS: z.number().default(DEFAULT_STOP_GRACE_S),
  mounts: z
    .array(
      z.object({
        volumeId: z.string().max(64).nullable().default(null),
        newName: z.string().max(200).default(""),
        mountPath: z.string().max(4096),
        readOnly: z.boolean().default(false),
      }),
    )
    .max(64)
    .default([]),
})
export const serviceBody = serviceSpec.extend({ enabled: z.boolean().default(true) })
export const serviceEnabledBody = z.object({ enabled: z.boolean() })
export const siteDomainBody = z.object({ domain: z.string().max(1000), wwwRedirect: z.boolean().default(false) })
export const cloudflarePreviewBody = z.object({ token: z.string().max(1000) })
export const cloudflareApplyBody = cloudflarePreviewBody.extend({ planHash: z.string().max(64) })
const pathPrefix = z
  .string()
  .refine(
    (value) => /^\/[\x21-\x7e]{0,255}$/.test(value),
    "Start each path with /, use at most 256 characters, and write spaces and other special characters as in the address bar, such as %20.",
  )
export const purgeCacheBody = z.object({ prefixes: z.array(pathPrefix).min(1).max(32).optional() })
export const networkBody = z.object({
  dnsResolvers: z.array(z.string()).max(8),
  internalDnsZones: z.array(z.object({ zone: z.string(), resolver: z.string() })).max(64),
  egressDenyCidrs: z.array(z.string()).max(256),
  egressAllowCidrs: cidrRules.max(256),
})
export const adminLimitsBody = z.object({ globalDailyUsd: z.number() })
export const pausedBody = z.object({ paused: z.boolean() })
export const relayEnabledBody = z.object({ enabled: z.boolean() })
const optionalSetting = z
  .string()
  .trim()
  .max(4096)
  .nullable()
  .transform((value) => value || null)
export const relaySettingsBody = z
  .object({
    ssh: z.boolean(),
    publicApps: z.boolean(),
    sharedCertificate: z.boolean(),
    directoryUrl: z.string().trim().max(2000),
    directoryCaBundle: optionalSetting,
    spkiPin: optionalSetting,
    caBundle: optionalSetting,
    allowPrivateAddresses: z.boolean(),
  })
  .partial()
export const relayTermsBody = z.object({ directoryUrl: z.string().max(2000) })
export const relayCertificateBody = z.object({ name: z.string().max(253) })
const optionalBaseUrl = z
  .string()
  .max(2000)
  .superRefine((value, ctx) => {
    const parsed = parseBaseUrl(value)
    if (!parsed.ok) ctx.addIssue({ code: "custom", message: parsed.error })
  })

export const providerBody = z.object({
  api: z.enum(LLM_APIS).optional(),
  apiKey: z.string().max(4096).nullable().optional(),
  baseUrl: optionalBaseUrl.nullable().optional(),
  readPages: z.boolean().optional(),
  clearKey: z.boolean().optional(),
  options: z.record(z.string().max(40), z.string().max(200)).optional(),
})

export const createProviderBody = providerBody.extend({ name: z.string().trim().min(1).max(64) })

const pricePerMtok = z.number().finite().nonnegative().max(MAX_MODEL_PRICE)

const usdPerMtok = z.object({
  input: pricePerMtok,
  output: pricePerMtok,
  cacheRead: pricePerMtok.nullable().optional(),
  cacheWrite: pricePerMtok.nullable().optional(),
})

export const modelRoleBody = z.object({
  provider: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(200),
  effort: z.enum(LLM_EFFORTS).nullable().optional(),
  reasoning: z.boolean().nullable().optional(),
  maxTokens: z.number().int().positive().max(1_000_000).nullable().optional(),
  contextTokens: z.number().int().positive().max(10_000_000).nullable().optional(),
  usdPerMtok: usdPerMtok.nullable().optional(),
})

const presetName = z
  .string()
  .trim()
  .min(1, "Enter a name for the preset.")
  .max(48, "Use at most 48 characters for the preset name.")
  .refine((name) => !hasControlChar(name), "The preset name can't contain line breaks or control characters.")
export const modelPresetBody = z.object({
  name: presetName,
  description: z.string().trim().max(200, "Use at most 200 characters for the description.").optional(),
  systemAdminsOnly: z.boolean().optional(),
})
export const createModelPresetBody = modelPresetBody.extend({ copyFrom: z.string().min(1).max(64) })
export const defaultModelPresetBody = z.object({ id: z.string().min(1).max(64) })
export const workspaceModelPresetBody = z.object({ presetId: z.string().min(1).max(64).nullable() })

const scoped = {
  name: z.string().min(1).max(64),
  description: z.string().max(2000).default(""),
  confidentiality,
  acl: z.array(principal).default([]),
}

export const storageState = z.object({
  cookies: z.array(z.looseObject({ name: z.string(), value: z.string(), domain: z.string(), path: z.string() })).default([]),
  origins: z.array(z.object({ origin: z.string(), localStorage: z.array(z.object({ name: z.string(), value: z.string() })).default([]) })).default([]),
})

export const credentialBody = z.object({
  ...scoped,
  targetDomains: z.array(z.string()).default([]),
  env: z.array(z.object({ key: z.string(), value: z.string().nullable(), secret: z.boolean().default(true) })).optional(),
  storageState: storageState.optional(),
})
export const createCredentialBody = credentialBody.extend({ scope, kind: z.enum(["env", "storage_state"]) })

export const mcpServerBody = z.object({
  ...scoped,
  url: z.string().min(1).max(2000),
  headers: z.array(z.object({ name: z.string(), value: z.string().nullable(), secret: z.boolean().default(true) })).default([]),
  integrity: z.enum(["CLEAN", "TAINTED"]).default("TAINTED"),
})
export const createMcpServerBody = mcpServerBody.extend({ scope })

export const loginVmBody = z.object({
  targetScope: scope,
  targetCredentialId: z.string().max(64).nullable().default(null),
  workspaceId: z.string().max(64).nullable().default(null),
  startUrl: z.httpUrl().max(2000).optional(),
})
const targetDomains = z.array(z.string().max(253)).max(64)
export const loginVmPreviewBody = z.object({ targetDomains })
export const loginVmSaveBody = z.object({
  name: z.string().max(64).default(""),
  description: z.string().max(2000).default(""),
  targetDomains,
  confidentiality: confidentiality.default("PRIVATE"),
  acl: z.array(principal).default([]),
})

const platform = z.enum(["slack", "discord", "github"])
export const integrationBody = z.object({ name: z.string(), config: z.record(z.string(), z.string().nullable()) })
export const createIntegrationBody = integrationBody.extend({ platform })
export const dataSourceBody = z.object({
  name: z.string(),
  integrationId: z.string().nullable().default(null),
  confidentiality,
  integrity: z.enum(["CLEAN", "TAINTED"]),
  sourceConfig: z.string().max(16384).default("{}"),
  acl: z.array(principal).default([]),
})
export const createDataSourceBody = dataSourceBody.extend({ kind: z.enum(["slack", "discord", "github", "push"]) })
export const dataSourceReindexBody = z.object({
  dataSourceId: z.string().min(1).max(64).optional(),
  mode: z.enum(["lexical", "embeddings", "retry_failed", "purge_embeddings"]).default("lexical"),
})
const searchId = (what: string) =>
  z.string(`${what} is required.`).refine((v) => v.trim() !== "" && !v.includes("\0") && v.length <= 512, `${what} must be 1-512 characters.`)
const wholeNumber = (max: number, message: string) =>
  z
    .string()
    .refine((v) => /^[1-9]\d{0,9}$/.test(v) && Number(v) <= max, message)
    .transform(Number)
const lineNumber = wholeNumber(Number.MAX_SAFE_INTEGER, "Line numbers must be whole numbers from 1.").optional()
export const MAX_SEARCH_BYTES = 512
export const searchParams = z
  .object({
    q: z
      .string("Enter something to search for.")
      .transform((v) => v.replace(/[\t\r\n]/g, " ").trim())
      .pipe(
        z
          .string()
          .min(1, "Enter something to search for.")
          .refine((v) => !hasControlChar(v), "The search can't contain control characters.")
          .refine((v) => new TextEncoder().encode(v).length <= MAX_SEARCH_BYTES, `The search can be up to ${MAX_SEARCH_BYTES} bytes. Shorten it.`),
      ),
    scope: z.enum(["all", "workspace"]).default("all"),
    workspace_id: searchId("workspace_id").optional(),
    current_workspace_id: z.string().optional(),
    types: z.enum(["all", "sessions", "data_sources"]).default("all"),
    limit: wholeNumber(20, "limit must be a whole number from 1 to 20.").optional(),
  })
  .refine((v) => v.scope === "all" || v.workspace_id !== undefined, "workspace_id is required when scope is workspace.")
  .refine((v) => v.scope === "workspace" || v.workspace_id === undefined, "workspace_id can only be used when scope is workspace.")
export const searchDocumentParams = z
  .object({
    data_source_id: searchId("data_source_id"),
    doc_id: searchId("doc_id"),
    limit: wholeNumber(400, "limit must be a whole number from 1 to 400.").default(400),
    start_line: lineNumber,
    end_line: lineNumber,
    focus_line: lineNumber,
    current_workspace_id: z.string().optional(),
  })
  .refine((v) => [v.start_line, v.end_line, v.focus_line].filter((n) => n !== undefined).length <= 1, "Use only one of start_line, end_line and focus_line.")
export const searchAttachmentParams = z.object({
  data_source_id: searchId("data_source_id"),
  doc_id: searchId("doc_id"),
  attachment_id: searchId("attachment_id"),
})
export const pushDocumentBody = z.object({
  doc_id: z.string().min(1).max(512),
  title: z.string().optional(),
  author: z.string().optional(),
  ts: z.string().max(64).optional(),
  integrity: z.enum(["CLEAN", "TAINTED"]).optional(),
  body: z.string(),
  metadata: z
    .record(z.string(), z.unknown())
    .refine((value) => JSON.stringify(value).length <= 64 * 1024, "metadata can be up to 64 KB.")
    .optional(),
  attachments: z
    .array(z.object({ filename: z.string().min(1), mime_type: z.string().default("application/octet-stream"), content_base64: z.base64() }))
    .max(32)
    .optional(),
})

export const triggerChannelBody = z.object({
  name: z.string(),
  integrationId: z.string(),
  externalChannelId: z.string().max(200).default(""),
  confidentiality,
  integrity: z.enum(["CLEAN", "TAINTED"]),
  triggerMode: z.enum(["mention", "dm", "all"]),
  acl: z.array(principal).default([]),
  workspaceId: z.string().nullable().default(null),
})
export const notificationChannelBody = z.object({
  label: z.string().max(64).default(""),
  url: z.string().max(2048).nullable().default(null),
  events: z.array(z.string()).min(1).max(32),
  enabled: z.boolean().default(true),
})
export const createNotificationChannelBody = notificationChannelBody.extend({
  ownerKind: z.enum(["user", "workspace"]),
  workspaceId: z.string().nullable().default(null),
  kind: z.enum(["slack_dm", "discord_dm", "webhook"]),
})

const idList = z.array(z.string().max(64)).max(64).default([])
const messageText = z.string().max(200_000).default("")
export const messageBody = z.object({ text: messageText, attachmentIds: idList })
export const createSessionBody = messageBody.extend({
  entryMode: z.enum(["plan", "direct_execution"]).default("plan"),
  credentialIds: idList,
  mcpServerIds: idList,
  cwd: z.string().max(4096).default(""),
})
export const customInstructionsBody = z.object({ text: z.string().max(64 * 1024) })
export const personalSkillBody = z.object({
  name: z.string().trim().max(256),
  description: z.string().max(8 * 1024),
  bodyMd: z.string().max(256 * 1024),
  disableModelInvocation: z.boolean().default(false),
  userInvocable: z.boolean().default(true),
  argumentHint: z.string().max(4096).default(""),
})
export const enterExecutionBody = z.object({ text: messageText, credentialIds: idList, mcpServerIds: idList })
export const stopSubagentsBody = z.object({ runIds: z.array(z.string().min(1)).min(1).max(64).optional() })
export const sessionPatchBody = z.object({ title: z.string().trim().min(1).max(MAX_SESSION_TITLE) })
export const addSessionCredentialBody = z.object({ credentialId: z.string().max(64) })
export const addSessionMcpServerBody = z.object({ mcpServerId: z.string().max(64) })

export const sessionTimeLimitBody = z.object({ minutes: z.number().nullable() })
export const extendSessionBody = z.object({ budgetUsd: z.number().positive().max(10_000) })

const maxRuntimeMin = z.number().int().positive().max(MAX_TIME_LIMIT_MIN)
const statusCode = z.number().int().min(0).max(999)
export const checkConfigBody = z.object({
  url: z.string().max(4096).optional(),
  method: z.enum(["GET", "HEAD"]).optional(),
  path: z.string().max(4096).optional(),
  expectStatus: z.tuple([statusCode, statusCode]).optional(),
  expectSubstring: z.string().max(4096).optional(),
  failSubstring: z.string().max(4096).optional(),
  query: z.string().max(4096).optional(),
})
const count = z.number().int().min(-1_000_000).max(1_000_000)
export const scheduleUpdateBody = z.object({
  name: z.string().max(200),
  prompt: z.string().max(64 * 1024),
  mode: z.enum(["plan", "execution", "script"]),
  credentialIds: idList,
  mcpServerIds: idList,
  rrule: z.string().max(1000),
  dtstart: z.string().max(40),
  tzid: z.string().max(64),
  maxRuntimeMin,
  enabled: z.boolean(),
  checkKind: z.enum(["none", "command", "http", "web_site", "data_source"]).default("none"),
  checkCommand: z
    .string()
    .max(16 * 1024)
    .default(""),
  checkCwd: z.string().max(4096).default("."),
  checkTimeoutS: count.default(30),
  checkCredentialIds: idList,
  checkConfig: checkConfigBody.nullable().default(null),
  checkWebSiteId: z.string().max(64).nullable().default(null),
  checkDataSourceId: z.string().max(64).nullable().default(null),
  triggerAfterFailures: count.default(1),
  cooldownMin: count.default(15),
  retriggerPolicy: z.enum(["cooldown", "on_transition"]).default("cooldown"),
  maxTriggersPerDay: count.default(20),
})
export const scheduleBody = scheduleUpdateBody.extend({
  prompt: z
    .string()
    .max(64 * 1024)
    .default(""),
  maxRuntimeMin: maxRuntimeMin.default(30),
  enabled: z.boolean().default(true),
})
export const decideApprovalBody = z.object({
  decision: z.enum(["approve", "reject"]),
  reason: z.string().max(4000).optional(),
  planMd: z
    .string()
    .max(64 * 1024)
    .optional(),
  prompt: z
    .string()
    .max(64 * 1024)
    .optional(),
  credentialIds: z.array(z.string().max(64)).max(64).optional(),
  mcpServerIds: z.array(z.string().max(64)).max(64).optional(),
  schedule: scheduleUpdateBody.optional(),
  site: webSiteSpec.extend({ enabled: z.boolean().optional() }).optional(),
  siteEnabled: z.boolean().default(true),
  swapSiteId,
  service: serviceSpec.extend({ enabled: z.boolean().optional() }).optional(),
})

export const requestSearchParams = z.object({
  q: z.string().max(500, "The search can be up to 500 characters. Shorten it.").default(""),
  outcome: z.enum(REQUEST_OUTCOMES).optional(),
  kind: z.enum(APPROVAL_KINDS).optional(),
  workspace_id: searchId("workspace_id").optional(),
  decided_by: searchId("decided_by").optional(),
  limit: wholeNumber(10_000, "limit must be a whole number from 1 to 10000.").default(50),
})

export const runCheckBody = z.object({ dryRun: z.boolean().default(true) })

export type RunCheckBody = z.input<typeof runCheckBody>
export type ScheduleBody = z.input<typeof scheduleBody>
export type LoginVmBody = z.input<typeof loginVmBody>
export type LoginVmSaveBody = z.input<typeof loginVmSaveBody>
export type MessageBody = z.input<typeof messageBody>
export type CreateSessionBody = z.input<typeof createSessionBody>
export type PersonalSkillBody = z.input<typeof personalSkillBody>
export type EnterExecutionBody = z.input<typeof enterExecutionBody>
export type DecideApprovalBody = z.input<typeof decideApprovalBody>
export type TriggerChannelBody = z.input<typeof triggerChannelBody>
export type NotificationChannelBody = z.input<typeof notificationChannelBody>
export type CreateNotificationChannelBody = z.input<typeof createNotificationChannelBody>
export type IntegrationBody = z.input<typeof integrationBody>
export type CreateIntegrationBody = z.input<typeof createIntegrationBody>
export type DataSourceBody = z.input<typeof dataSourceBody>
export type CreateDataSourceBody = z.input<typeof createDataSourceBody>
export type SearchParams = z.output<typeof searchParams>
export type RequestSearchParams = z.output<typeof requestSearchParams>
export type RequestSearchInput = z.input<typeof requestSearchParams>
export type SearchDocumentParams = z.output<typeof searchDocumentParams>
export type SearchAttachmentParams = z.output<typeof searchAttachmentParams>
export type SearchInput = z.input<typeof searchParams>
export type SearchDocumentInput = z.input<typeof searchDocumentParams>
export type SearchAttachmentInput = z.input<typeof searchAttachmentParams>
export type DataSourceReindexBody = z.input<typeof dataSourceReindexBody>
export type LoginBody = z.input<typeof loginBody>
export type EnrollBody = z.input<typeof enrollBody>
export type WorkspaceBody = z.input<typeof workspaceBody>
export type WorkspacePatchBody = z.input<typeof workspacePatchBody>
export type SshKeyBody = z.input<typeof sshKeyBody>
export type SiteDomainBody = z.input<typeof siteDomainBody>
export type WebSiteBody = z.input<typeof webSiteBody>
export type WebSiteInput = z.output<typeof webSiteSpec>
export type ServiceBody = z.input<typeof serviceBody>
export type CredentialBody = z.input<typeof credentialBody>
export type CreateCredentialBody = z.input<typeof createCredentialBody>
export type McpServerBody = z.input<typeof mcpServerBody>
export type CreateMcpServerBody = z.input<typeof createMcpServerBody>
export type NetworkInput = z.output<typeof networkBody>
export type InviteBody = z.input<typeof inviteBody>
export type ProviderBody = z.input<typeof providerBody>
export type CreateProviderBody = z.input<typeof createProviderBody>
export type ModelRoleBody = z.input<typeof modelRoleBody>
export type ModelPresetBody = z.input<typeof modelPresetBody>
export type CreateModelPresetBody = z.input<typeof createModelPresetBody>
