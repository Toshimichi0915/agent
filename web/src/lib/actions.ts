import {
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser"

import { api, encodePath, type Result } from "./api"
import { disconnect, refresh, signedOut } from "./store"
import type {
  CloudflareApplied,
  CloudflarePlan,
  ContainerService,
  CreateCredentialBody,
  CreateDataSourceBody,
  CreateIntegrationBody,
  CreateMcpServerBody,
  CreateModelPresetBody,
  CreateNotificationChannelBody,
  CreateProviderBody,
  CreateSessionBody,
  CredentialBody,
  DataSourceBody,
  DataSourceReindexBody,
  DataSourceSearchStatus,
  DecideApprovalBody,
  DomainRecords,
  EnrollBody,
  EnterExecutionBody,
  ID,
  IntegrationBody,
  InviteBody,
  LlmRole,
  LoginBody,
  LoginVmBody,
  LoginVmPreview,
  LoginVmSaveBody,
  McpServerBody,
  MessageBody,
  ModelPresetBody,
  ModelRoleBody,
  NotificationChannelBody,
  PersonalSkillBody,
  Platform,
  ProviderBody,
  ProviderModelOption,
  RelayAdvancedSettings,
  RelaySettings,
  RequestSearchInput,
  ResourceKind,
  Role,
  RunCheckBody,
  ScheduleBody,
  ScheduleCheckRun,
  Scope,
  SearchAttachmentInput,
  SearchDocument,
  SearchDocumentInput,
  SearchInput,
  ServiceBody,
  ServiceRestart,
  ServiceVolume,
  SiteDomainBody,
  SiteProcess,
  SshKeyBody,
  TriggerChannelBody,
  WebSiteBody,
  WorkspaceBody,
  WorkspacePatchBody,
} from "./types"

export type { Result }

async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<Result<T>> {
  const r = await api<T>(method, path, body)
  if (r.ok) await refresh()
  return r
}

async function field<K extends string>(pending: Promise<Result<Record<K, string>>>, key: K): Promise<Result<string>> {
  const r = await pending
  return r.ok ? { ok: true, value: r.value[key] } : r
}

type Ceremony<O> = { ceremonyId: string; options: O }

async function passkey<O, R>(
  options: Promise<Result<Ceremony<O>>>,
  prompt: (optionsJSON: O) => Promise<R>,
): Promise<Result<{ ceremonyId: string; response: R }>> {
  const r = await options
  if (!r.ok) return r
  try {
    return { ok: true, value: { ceremonyId: r.value.ceremonyId, response: await prompt(r.value.options) } }
  } catch (e) {
    const cancelled = !(e instanceof Error) || e.name === "NotAllowedError" || e.name === "AbortError"
    return { ok: false, error: cancelled ? "The passkey prompt was cancelled or timed out." : e.message }
  }
}

const registerPasskey = (path: string, body?: unknown) =>
  passkey(api<Ceremony<PublicKeyCredentialCreationOptionsJSON>>("POST", path, body), (optionsJSON) => startRegistration({ optionsJSON }))

export const authState = () => api<{ initialized: boolean }>("GET", "/api/auth/state")

export const login = (username: string, password: string) => call("POST", "/api/auth/login", { username, password } satisfies LoginBody)

export async function loginWithPasskey(): Promise<Result> {
  const p = await passkey(api<Ceremony<PublicKeyCredentialRequestOptionsJSON>>("POST", "/api/auth/passkey/options"), (optionsJSON) =>
    startAuthentication({ optionsJSON }),
  )
  return p.ok ? call("POST", "/api/auth/passkey/login", p.value) : p
}

export async function logout(): Promise<Result> {
  disconnect()
  const r = await api("POST", "/api/auth/logout")
  if (r.ok) signedOut()
  else void refresh()
  return r
}

export async function enroll(code: string, username: string, password?: string): Promise<Result> {
  if (password !== undefined) return call("POST", "/api/auth/enroll", { code, username, password } satisfies EnrollBody)
  const p = await registerPasskey("/api/auth/enroll/passkey-options", { code, username })
  return p.ok ? call("POST", "/api/auth/enroll", { code, username, passkey: p.value } satisfies EnrollBody) : p
}

export const setPassword = (next: string, current?: string) => call("PUT", "/api/me/password", { current, next })
export const removePassword = (current: string) => call("DELETE", "/api/me/password", { current })

export async function addPasskey(device: string): Promise<Result> {
  const p = await registerPasskey("/api/me/passkeys/options")
  return p.ok ? call("POST", "/api/me/passkeys", { ...p.value, device }) : p
}
export const renamePasskey = (id: ID, device: string) => call("PATCH", `/api/me/passkeys/${encodeURIComponent(id)}`, { device })
export const removePasskey = (id: ID) => call("DELETE", `/api/me/passkeys/${encodeURIComponent(id)}`)

export const revokeConsoleSession = (id: ID) => call("DELETE", `/api/me/console-sessions/${id}`)
export const revokeOtherConsoleSessions = () => call("POST", "/api/me/console-sessions/revoke-others")

export const markNotificationsRead = (read: boolean, ids?: number[]) => call("POST", "/api/notifications/read", { ids, read })
export const markSessionNotificationsRead = (sessionId: ID) => call("POST", "/api/notifications/read", { sessionId, read: true })

export const setUserRole = (userId: ID, role: Role) => call("PATCH", `/api/users/${userId}`, { role })
export const setUserDisabled = (userId: ID, disabled: boolean) => call("PATCH", `/api/users/${userId}`, { disabled })
export const resetUserPassword = (userId: ID) => field(call<{ password: string }>("POST", `/api/users/${userId}/reset-password`), "password")
export const setExternalId = (userId: ID, platform: Platform, value: string) =>
  call("PUT", `/api/users/${userId}/external-ids/${platform}`, { externalId: value.trim() || null })

export const createInvite = (role: Role, days: number) => field(call<{ code: string }>("POST", "/api/invites", { role, days } satisfies InviteBody), "code")
export const revokeInvite = (id: ID) => call("DELETE", `/api/invites/${id}`)

export const saveGroup = (id: ID | null, name: string) => (id ? call("PATCH", `/api/groups/${id}`, { name }) : call("POST", "/api/groups", { name }))
export const deleteGroup = (id: ID) => call("DELETE", `/api/groups/${id}`)
export const setGroupAdmin = (groupId: ID, userId: ID, isAdmin: boolean) => call("PUT", `/api/groups/${groupId}/members/${userId}`, { isAdmin })
export const addGroupMember = (groupId: ID, userId: ID) => setGroupAdmin(groupId, userId, false)
export const removeGroupMember = (groupId: ID, userId: ID) => call("DELETE", `/api/groups/${groupId}/members/${userId}`)

export const setGlobalDailyUsd = (globalDailyUsd: number) => call("PUT", "/api/admin/limits", { globalDailyUsd })
export const setPaused = (paused: boolean) => call("PUT", "/api/admin/paused", { paused })
const withQuery = (path: string, params: Record<string, string | undefined>) =>
  `${path}?${new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined))}`
export const searchUrl = (params: SearchInput) => withQuery("/api/search", params)
export const pastRequestsUrl = (params: RequestSearchInput) => withQuery("/api/approvals", params)
export const previewDocument = (params: SearchDocumentInput, signal?: AbortSignal) =>
  api<SearchDocument>("GET", withQuery("/api/search/document", params), undefined, signal)
export const searchAttachmentUrl = (params: SearchAttachmentInput) => withQuery("/api/search/attachment", params)
export const getDataSourceSearchStatus = () => api<DataSourceSearchStatus>("GET", "/api/admin/data-source-search/status")
export const reindexDataSourceSearch = (body: DataSourceReindexBody) => call("POST", "/api/admin/data-source-search/reindex", body)
export const turnRelay = (enabled: boolean) => call("PUT", "/api/admin/relay/enabled", { enabled })
export const changeRelaySettings = (settings: Partial<RelaySettings & RelayAdvancedSettings>) => call("PATCH", "/api/admin/relay/settings", settings)
export const acceptRelayTerms = (directoryUrl: string) => call("POST", "/api/admin/relay/terms", { directoryUrl })
export const reconnectRelay = () => call("POST", "/api/admin/relay/reconnect")
export const retryRelayCertificate = (name: string) => call("POST", "/api/admin/relay/certificates/retry", { name })
export const createProvider = (body: CreateProviderBody) => call("POST", "/api/admin/providers", body)
export const saveProvider = (name: string, body: ProviderBody) => call("PUT", `/api/admin/providers/${encodeURIComponent(name)}`, body)
export const deleteProvider = (name: string) => call("DELETE", `/api/admin/providers/${encodeURIComponent(name)}`)
export async function listProviderModels(name: string, signal?: AbortSignal): Promise<Result<ProviderModelOption[]>> {
  const r = await api<{ models: ProviderModelOption[] }>("GET", `/api/admin/providers/${encodeURIComponent(name)}/models`, undefined, signal)
  return r.ok ? { ok: true, value: r.value.models } : r
}
export const updateModelRole = (presetId: ID, role: LlmRole, body: ModelRoleBody) =>
  call("PUT", `/api/admin/model-presets/${encodeURIComponent(presetId)}/models/${encodeURIComponent(role)}`, body)
export const clearModelRole = (presetId: ID, role: LlmRole) =>
  call("DELETE", `/api/admin/model-presets/${encodeURIComponent(presetId)}/models/${encodeURIComponent(role)}`)
export const createModelPreset = (body: CreateModelPresetBody) => field(call<{ id: ID }>("POST", "/api/admin/model-presets", body), "id")
export const updateModelPreset = (id: ID, body: ModelPresetBody) => call("PUT", `/api/admin/model-presets/${encodeURIComponent(id)}`, body)
export const deleteModelPreset = (id: ID) => call("DELETE", `/api/admin/model-presets/${encodeURIComponent(id)}`)
export const setDefaultModelPreset = (id: ID) => call("PUT", "/api/admin/default-model-preset", { id })
export const setWorkspaceModelPreset = (workspaceId: ID, presetId: ID | null) => call("PUT", `/api/workspaces/${workspaceId}/model-preset`, { presetId })

export const createWorkspace = (input: WorkspaceBody) => field(call<{ id: ID }>("POST", "/api/workspaces", input), "id")
export const updateWorkspace = (id: ID, patch: WorkspacePatchBody) => call("PATCH", `/api/workspaces/${id}`, patch)

export const saveMyInstructions = (text: string) => call("PUT", "/api/me/custom-instructions", { text })
export const savePersonalSkill = (id: ID | null, body: PersonalSkillBody) =>
  id ? call("PUT", `/api/me/skills/${id}`, body) : call<{ id: ID }>("POST", "/api/me/skills", body)
export const deletePersonalSkill = (id: ID) => call("DELETE", `/api/me/skills/${id}`)
export const deleteWorkspace = (id: ID) => call("DELETE", `/api/workspaces/${id}`)

export const deletePath = (workspaceId: ID, path: string) => call("DELETE", `/api/workspaces/${workspaceId}/files/${encodePath(path)}`)
export const clearCache = (workspaceId: ID) => call("POST", `/api/workspaces/${workspaceId}/cache/clear`)
export function uploadFile(workspaceId: ID, file: File) {
  const body = new FormData()
  body.append("file", file)
  return call<{ id: ID }>("POST", `/api/workspaces/${workspaceId}/uploads`, body)
}
export const deleteUpload = (workspaceId: ID, uploadId: ID) => call("DELETE", `/api/workspaces/${workspaceId}/uploads/${uploadId}`)

export const setResourceEnabled = (workspaceId: ID, kind: ResourceKind, resourceId: ID, enabled: boolean) =>
  call(enabled ? "PUT" : "DELETE", `/api/workspaces/${workspaceId}/resources/${kind}/${resourceId}`)

export function saveCredential({ id, scope, ...body }: CredentialBody & { id: ID | null; scope: Scope }) {
  return id ? call("PUT", `/api/credentials/${id}`, body) : call("POST", "/api/credentials", { ...body, scope, kind: "env" } satisfies CreateCredentialBody)
}
export const deleteCredential = (id: ID) => call("DELETE", `/api/credentials/${id}`)

export function saveMcpServer({ id, scope, ...body }: McpServerBody & { id: ID | null; scope: Scope }) {
  return id ? call("PUT", `/api/mcp-servers/${id}`, body) : call("POST", "/api/mcp-servers", { ...body, scope } satisfies CreateMcpServerBody)
}
export const deleteMcpServer = (id: ID) => call("DELETE", `/api/mcp-servers/${id}`)

export function saveIntegration({ id, platform, ...body }: IntegrationBody & { id: ID | null; platform: Platform }) {
  return id ? call("PUT", `/api/integrations/${id}`, body) : call("POST", "/api/integrations", { ...body, platform } satisfies CreateIntegrationBody)
}
export const deleteIntegration = (id: ID) => call("DELETE", `/api/integrations/${id}`)

export function saveDataSource({ id, kind, ...body }: DataSourceBody & { id: ID | null; kind: CreateDataSourceBody["kind"] }) {
  return id
    ? call<{ id?: ID; token?: string | null }>("PUT", `/api/data-sources/${id}`, body)
    : call<{ id?: ID; token?: string | null }>("POST", "/api/data-sources", { ...body, kind } satisfies CreateDataSourceBody)
}
export const deleteDataSource = (id: ID) => call("DELETE", `/api/data-sources/${id}`)
export const rotateDataSourceToken = (id: ID) => field(call<{ token: string }>("POST", `/api/data-sources/${id}/token`), "token")
export async function syncDataSource(id: ID): Promise<Result> {
  const r = await api("POST", `/api/data-sources/${id}/sync`)
  await refresh()
  return r
}

export const saveTriggerChannel = ({ id, ...body }: TriggerChannelBody & { id: ID | null }) =>
  id ? call("PUT", `/api/trigger-channels/${id}`, body) : call("POST", "/api/trigger-channels", body)
export const deleteTriggerChannel = (id: ID) => call("DELETE", `/api/trigger-channels/${id}`)

export const createNotificationChannel = (body: CreateNotificationChannelBody) => call("POST", "/api/notification-channels", body)
export const updateNotificationChannel = (id: ID, body: NotificationChannelBody) => call("PUT", `/api/notification-channels/${id}`, body)
export const deleteNotificationChannel = (id: ID) => call("DELETE", `/api/notification-channels/${id}`)
export const testNotificationChannel = (id: ID) => api("POST", `/api/notification-channels/${id}/test`)

const session = <T = unknown>(id: ID, verb: string, body?: unknown, stopSubagents = false) =>
  call<T>("POST", `/api/sessions/${id}/${verb}${stopSubagents ? "?cancel_subagents=true" : ""}`, body)

export const createSession = (workspaceId: ID, body: CreateSessionBody) =>
  field(call<{ id: ID }>("POST", `/api/workspaces/${workspaceId}/sessions`, body), "id")
export const renameSession = (id: ID, title: string) => call("PATCH", `/api/sessions/${id}`, { title })
export const sendMessage = (id: ID, body: MessageBody, stopSubagents = false) => session<{ movedToBackground: number }>(id, "messages", body, stopSubagents)
export const takePendingMessage = (id: ID, messageId: ID) =>
  call<{ text: string; attachmentIds: ID[] }>("DELETE", `/api/sessions/${id}/pending-messages/${messageId}`)
export const sendPendingNow = (id: ID, messageId: ID) =>
  call<{ movedToBackground: number }>("POST", `/api/sessions/${id}/pending-messages/${messageId}/send-now`)
export const interruptSession = (id: ID) => session(id, "interrupt")
export const closeSession = (id: ID, stopSubagents = false) => session(id, "close", undefined, stopSubagents)
export const abortSession = (id: ID) => session(id, "abort")
export const compactSession = (id: ID, stopSubagents = false) => session(id, "compact", undefined, stopSubagents)
export const rollbackSession = (id: ID, stopSubagents = false) => session(id, "rollback", undefined, stopSubagents)
export const enterExecution = (id: ID, body: EnterExecutionBody, stopSubagents = false) => session(id, "enter-execution", body, stopSubagents)
export const addSessionCredential = (id: ID, credentialId: ID, stopSubagents = false) => session(id, "credentials", { credentialId }, stopSubagents)
export const addSessionConnector = (id: ID, mcpServerId: ID, stopSubagents = false) => session(id, "mcp-servers", { mcpServerId }, stopSubagents)
export const stopSubagents = (id: ID, runIds?: ID[]) => session<{ cancelled: ID[]; notRunning: ID[] }>(id, "subagents/stop", { runIds })
export const moveSubagentsToBackground = (id: ID) => session<{ moved: number }>(id, "subagents/detach")
export const deliverSubagentResults = (id: ID) => session<{ delivered: boolean }>(id, "subagents/deliver")
export const extendSession = (id: ID, budgetUsd: number) => session(id, "extend", { budgetUsd })
export const setSessionTimeLimit = (id: ID, minutes: number | null) => call("PUT", `/api/sessions/${id}/time-limit`, { minutes })
export const followUpSession = (id: ID) => field(call<{ id: ID }>("POST", `/api/sessions/${id}/follow-up`), "id")
export const decideApproval = (id: ID, body: DecideApprovalBody, abortActive = false) =>
  call("POST", `/api/approvals/${id}/decide${abortActive ? "?abort_active=true" : ""}`, body)

export const saveSchedule = (workspaceId: ID, id: ID | null, body: Required<ScheduleBody>, abortActive = false) =>
  id
    ? call("PUT", `/api/workspaces/${workspaceId}/schedules/${id}${abortActive ? "?abort_active=true" : ""}`, body)
    : call("POST", `/api/workspaces/${workspaceId}/schedules`, body)
export const deleteSchedule = (workspaceId: ID, id: ID, abortActive = false) =>
  call("DELETE", `/api/workspaces/${workspaceId}/schedules/${id}${abortActive ? "?abort_active=true" : ""}`)
export const runCheck = (workspaceId: ID, id: ID, dryRun: boolean) =>
  call<{ run: ScheduleCheckRun }>("POST", `/api/workspaces/${workspaceId}/schedules/${id}/check`, { dryRun } satisfies RunCheckBody)
export const checkSandbox = (workspaceId: ID, action: "stop" | "restart") => call("POST", `/api/workspaces/${workspaceId}/check-sandbox/${action}`)

export const startLoginVm = (body: LoginVmBody) => call<{ id: ID; expiresAt: string }>("POST", "/api/login-vms", body)
export const loginVmTicket = (id: ID) => field(api<{ ticket: string }>("POST", `/api/login-vms/${id}/ticket`), "ticket")
export const previewLoginVm = (id: ID, targetDomains: string[]) => api<LoginVmPreview>("POST", `/api/login-vms/${id}/preview`, { targetDomains })
export const saveLoginVm = (id: ID, body: LoginVmSaveBody) => call<{ credentialId: ID }>("POST", `/api/login-vms/${id}/save`, body)
export const closeLoginVm = (id: ID) => call("DELETE", `/api/login-vms/${id}`)

export const addSshKey = (body: SshKeyBody) => call("POST", "/api/me/ssh-keys", body)
export const deleteSshKey = (id: ID) => call("DELETE", `/api/ssh-keys/${id}`)
export const stopShell = (workspaceId: ID, userId: ID) => call("DELETE", `/api/workspaces/${workspaceId}/shells/${userId}`)
export const resetShellHome = (workspaceId: ID, userId: ID, disconnect: boolean) =>
  call("POST", `/api/workspaces/${workspaceId}/shell/home/reset${disconnect ? "?disconnect=true" : ""}`, { userId })

export const saveSite = (workspaceId: ID, id: ID | null, body: WebSiteBody) =>
  id ? call("PUT", `/api/web-sites/${id}`, body) : call("POST", `/api/workspaces/${workspaceId}/web-sites`, body)
export const setSiteEnabled = (id: ID, enabled: boolean, swapSiteId?: ID) => call("POST", `/api/web-sites/${id}/enabled`, { enabled, swapSiteId })
export const deleteSite = (id: ID) => call("DELETE", `/api/web-sites/${id}`)
export const restartSite = (id: ID) => call<{ state: SiteProcess["state"] }>("POST", `/api/web-sites/${id}/restart`)
const services = (workspaceId: ID) => `/api/workspaces/${workspaceId}/services`
export const saveService = (workspaceId: ID, id: ID | null, body: ServiceBody) =>
  id ? call("PUT", `${services(workspaceId)}/${id}`, body) : call("POST", services(workspaceId), body)
export const setServiceEnabled = (s: ContainerService, enabled: boolean) => call("POST", `${services(s.workspaceId)}/${s.id}/enabled`, { enabled })
export const deleteService = (s: ContainerService) => call("DELETE", `${services(s.workspaceId)}/${s.id}`)
export const restartService = (s: ContainerService) => call<ServiceRestart>("POST", `${services(s.workspaceId)}/${s.id}/restart`)
export const updateServiceImage = (s: ContainerService) => call("POST", `${services(s.workspaceId)}/${s.id}/pull`)
export const pruneImages = (workspaceId: ID) => call<{ freedBytes: number }>("POST", `${services(workspaceId)}/images/prune`)
export const resetServicesDisk = (workspaceId: ID, force: boolean) => call("POST", `${services(workspaceId)}/disk/reset${force ? "?force=true" : ""}`)
export const deleteVolume = (v: ServiceVolume) => call("DELETE", `/api/workspaces/${v.workspaceId}/volumes/${v.id}`)
export const serviceSandbox = (workspaceId: ID, action: "start" | "stop" | "reboot") => call("POST", `/api/workspaces/${workspaceId}/service-sandbox/${action}`)
export const purgeImageCache = () => call<{ freedBytes: number }>("POST", "/api/admin/oci-cache/purge")
export const purgeSiteCache = (id: ID, prefixes?: string[]) => call("POST", `/api/web-sites/${id}/purge-cache`, { prefixes })
export const setSiteDomain = (id: ID, body: SiteDomainBody) => call("PUT", `/api/web-sites/${id}/domain`, body)
export const removeSiteDomain = (id: ID) => call("DELETE", `/api/web-sites/${id}/domain`)
export const siteDomainRecords = (id: ID, domain: string, www: boolean, signal: AbortSignal) =>
  api<{ domain: string; dns: DomainRecords }>(
    "GET",
    `/api/web-sites/${id}/domain-records?${new URLSearchParams({ domain, www: String(www) })}`,
    undefined,
    signal,
  )
export const pauseSiteDomain = (id: ID) => call("POST", `/api/web-sites/${id}/domain/pause`)
export const resumeSiteDomain = (id: ID) => call("POST", `/api/web-sites/${id}/domain/resume`)
export const checkSiteDomain = (id: ID) => call("POST", `/api/web-sites/${id}/domain/check`)
export const previewCloudflare = (id: ID, token: string) => api<CloudflarePlan>("POST", `/api/web-sites/${id}/domain/cloudflare/preview`, { token })
export const applyCloudflare = (id: ID, token: string, planHash: string) =>
  call<CloudflareApplied>("POST", `/api/web-sites/${id}/domain/cloudflare/apply`, { token, planHash })
export const webSandbox = (workspaceId: ID, action: "start" | "stop" | "reboot") => call("POST", `/api/workspaces/${workspaceId}/web-sandbox/${action}`)
