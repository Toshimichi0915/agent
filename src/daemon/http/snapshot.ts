import { existsSync } from "node:fs"

import type {
  ConsoleSession,
  Credential,
  DataSource,
  EnrollCode,
  EventType,
  Group,
  McpServer,
  Notification,
  Passkey,
  Platform,
  Scope,
  Snapshot,
  SshKey,
  Upload,
  User,
  Workspace,
} from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { aclPrincipals, canWriteScoped, eligible, isMember, isSysAdmin, isWorkspaceAdmin, RESOURCE_TABLES, type Labeled } from "../core/acl.ts"
import { IDLE_MS } from "../core/auth.ts"
import { channelView, type ChannelRow } from "../core/channels.ts"
import type { DataSourceRow } from "../core/data-sources.ts"
import { integrationView, type IntegrationRow } from "../core/integrations.ts"
import { skillSummary } from "../core/library.ts"
import { credentialEnv, mcpHeaders, storageSummary, type StorageState } from "../core/resources.ts"
import type { TriggerRow } from "../core/triggers.ts"
import type { UploadRow } from "../core/uploads.ts"
import { budgetAddableToday, spendBlocked, spentToday } from "../core/usage.ts"
import { inviteId } from "../core/users.ts"
import { openJson } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { ApprovalRow, CredentialRow, McpServerRow, ScheduleRow, SessionRow, SshKeyRow, UserRow, UserSkillRow, WorkspaceRow } from "../db/rows.ts"
import { checkSandboxViews } from "../engine/checkvm.ts"
import { safetyReasons } from "../engine/classifier.ts"
import { scheduleView } from "../engine/schedules.ts"
import { approvalView, sessionView } from "../engine/views.ts"
import { listProviders } from "../llm/index.ts"
import { presetsView } from "../llm/presets.ts"
import { diskBytes } from "../services/disk.ts"
import { enabledServices, serviceSandboxViews } from "../services/sandbox.ts"
import { serviceSettings, serviceViews, volumeViews } from "../services/services.ts"
import { sshServerView } from "../ssh/server.ts"
import { shellViews } from "../ssh/shells.ts"
import { webSandboxViews } from "../web/sandbox.ts"
import { siteViews, webHosting } from "../web/sites.ts"

const maskSecret = <T extends { value: string; secret: boolean }>(entry: T) => ({ ...entry, value: entry.secret ? null : entry.value })

function users(ctx: Ctx, me: UserRow): User[] {
  const admin = isSysAdmin(me)
  const rows = admin
    ? ctx.db.all<UserRow>("SELECT * FROM users ORDER BY username")
    : ctx.db.all<UserRow>(
        `SELECT * FROM users WHERE id = ? OR id IN (
           SELECT user_id FROM group_members WHERE group_id IN (SELECT group_id FROM group_members WHERE user_id = ?)
         ) ORDER BY username`,
        me.id,
        me.id,
      )
  return rows.map((row) => {
    const externalIds: Partial<Record<Platform, string>> = {}
    if (admin || row.id === me.id) {
      for (const e of ctx.db.all<{ platform: Platform; external_id: string }>(
        "SELECT platform, external_id FROM user_external_ids WHERE user_id = ?",
        row.id,
      )) {
        externalIds[e.platform] = e.external_id
      }
    }
    const detailed = admin || row.id === me.id
    const passkeyCount = detailed ? ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?", row.id)!.n : null
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      disabled: !!row.disabled,
      hasPassword: detailed ? !!row.password_hash : null,
      passkeyCount,
      externalIds,
      created: row.created,
    }
  })
}

function groups(ctx: Ctx, me: UserRow): Group[] {
  const rows = isSysAdmin(me)
    ? ctx.db.all<{ id: string; name: string; created: string }>("SELECT * FROM groups ORDER BY name")
    : ctx.db.all<{ id: string; name: string; created: string }>(
        "SELECT * FROM groups WHERE id IN (SELECT group_id FROM group_members WHERE user_id = ?) ORDER BY name",
        me.id,
      )
  return rows.map((g) => ({
    ...g,
    members: ctx.db
      .all<{ user_id: string; is_admin: number }>(
        "SELECT m.user_id, m.is_admin FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY u.username",
        g.id,
      )
      .map((m) => ({ userId: m.user_id, isAdmin: !!m.is_admin })),
  }))
}

function workspaceView(ctx: Ctx, w: WorkspaceRow): Workspace {
  const enabled = (kind: string) =>
    ctx.db
      .all<{ resource_id: string }>("SELECT resource_id FROM workspace_resources WHERE workspace_id = ? AND resource_kind = ? ORDER BY resource_id", w.id, kind)
      .map((r) => r.resource_id)
  return {
    id: w.id,
    name: w.name,
    ownerKind: w.owner_kind,
    ownerId: w.owner_id,
    quotaMb: w.quota_mb,
    egressAllowCidrs: json(w.egress_allow_cidrs),
    alwaysEnableSafetyChecks: !!w.always_enable_safety_checks,
    safetyReasons: safetyReasons(ctx, null, w),
    approvalPolicy: w.approval_policy,
    maxDailyUsd: w.max_daily_usd,
    dailyUsd: w.daily_usd,
    defaultSessionUsd: w.default_session_usd,
    defaultPlanTimeLimitMin: w.default_plan_time_limit_min,
    defaultExecutionTimeLimitMin: w.default_execution_time_limit_min,
    configInvalid: !!w.config_invalid,
    configInvalidReason: w.config_invalid_reason,
    sshEnabled: !!w.ssh_enabled,
    sshAllowInternalEgress: !!w.ssh_allow_internal_egress,
    webAllowInternalEgress: !!w.web_allow_internal_egress,
    serviceAllowInternalEgress: !!w.service_allow_internal_egress,
    customInstructions: w.custom_instructions,
    modelPresetId: w.model_preset_id,
    ...ctx.db.get<{ webAppsOn: number; publicWebApps: number }>(
      "SELECT COUNT(*) AS webAppsOn, COUNT(*) FILTER (WHERE visibility = 'public') AS publicWebApps FROM workspace_web_sites WHERE workspace_id = ? AND enabled = 1",
      w.id,
    )!,
    servicesOn: enabledServices(ctx, w.id).length,
    servicesDiskBytes: diskBytes(ctx, w.id),
    created: w.created,
    spentTodayUsd: spentToday(ctx, `workspace:${w.id}`),
    budgetAddableTodayUsd: budgetAddableToday(ctx, w),
    enabledDataSourceIds: enabled("data_source"),
    enabledCredentialIds: enabled("credential"),
    enabledMcpServerIds: enabled("mcp_server"),
    ineligibleIds: (["data_source", "credential", "mcp_server"] as const).flatMap((kind) =>
      ctx.db
        .all<Labeled>(`SELECT * FROM ${RESOURCE_TABLES[kind]}`)
        .filter((resource) => !eligible(ctx, w, kind, resource))
        .map((resource) => resource.id),
    ),
  }
}

const linked = (ctx: Ctx, w: WorkspaceRow, kind: string, id: string) =>
  !!ctx.db.get("SELECT 1 FROM workspace_resources WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?", w.id, kind, id)

function visibleScoped<T extends { id: string; scope: string; confidentiality: "PUBLIC" | "PRIVATE" }>(
  ctx: Ctx,
  me: UserRow,
  kind: "credential" | "mcp_server",
  rows: T[],
  mine: WorkspaceRow[],
): { row: T; readable: boolean }[] {
  return rows.flatMap((row) => {
    const acl = aclPrincipals(ctx, kind, row.id)
    const readable =
      isSysAdmin(me) ||
      canWriteScoped(ctx, me, { scope: row.scope as Scope, confidentiality: row.confidentiality, acl }) ||
      mine.some((w) => eligible(ctx, w, kind, row))
    return readable || mine.some((w) => linked(ctx, w, kind, row.id)) ? [{ row, readable }] : []
  })
}

function credentialView(ctx: Ctx, row: CredentialRow, readable: boolean): Credential {
  const about = {
    id: row.id,
    scope: row.scope as Scope,
    name: row.name,
    createdBy: row.created_by_user_id,
    kind: row.kind,
    confidentiality: row.confidentiality,
    created: row.created,
    updated: row.updated,
  }
  if (!readable) return { ...about, description: "", targetDomains: [], env: [], storage: [], acl: [] }
  return {
    ...about,
    description: row.description,
    targetDomains: json(row.target_domains),
    env: credentialEnv(ctx, row).map(maskSecret),
    storage: row.kind === "storage_state" ? storageSummary(openJson<StorageState>(ctx.key, row.encrypted_blob)) : [],
    acl: aclPrincipals(ctx, "credential", row.id),
  }
}

function mcpServerView(ctx: Ctx, row: McpServerRow, readable: boolean): McpServer {
  if (!readable) {
    const { id, name, confidentiality, integrity, created, updated } = row
    return {
      id,
      scope: row.scope as Scope,
      name,
      createdBy: row.created_by_user_id,
      url: "",
      headers: [],
      confidentiality,
      integrity,
      description: "",
      acl: [],
      created,
      updated,
    }
  }
  return {
    id: row.id,
    scope: row.scope as Scope,
    name: row.name,
    createdBy: row.created_by_user_id,
    url: row.url,
    headers: mcpHeaders(ctx, row).map(maskSecret),
    confidentiality: row.confidentiality,
    integrity: row.integrity,
    description: row.description,
    acl: aclPrincipals(ctx, "mcp_server", row.id),
    created: row.created,
    updated: row.updated,
  }
}

function dataSources(ctx: Ctx, me: UserRow, mine: WorkspaceRow[]): DataSource[] {
  const admin = isSysAdmin(me)
  return ctx.db
    .all<DataSourceRow>("SELECT * FROM data_sources ORDER BY name")
    .filter((dataSource) => admin || mine.some((w) => eligible(ctx, w, "data_source", dataSource) || linked(ctx, w, "data_source", dataSource.id)))
    .map((dataSource) => ({
      id: dataSource.id,
      name: dataSource.name,
      kind: dataSource.kind,
      ownerWorkspaceId: dataSource.owner_workspace_id,
      integrationId: dataSource.integration_id,
      confidentiality: dataSource.confidentiality,
      integrity: dataSource.integrity,
      sourceConfig: admin ? dataSource.source_config : "{}",
      tokenHint: admin ? (dataSource.ingest_token_hash?.slice(0, 8) ?? null) : null,
      lastSync: dataSource.last_sync,
      syncError: admin ? (ctx.runtime.syncErrors.get(dataSource.id) ?? null) : null,
      docCount: ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_documents WHERE data_source_id = ?", dataSource.id)!.n,
      acl: aclPrincipals(ctx, "data_source", dataSource.id),
      created: dataSource.created,
    }))
}

export function buildSnapshot(ctx: Ctx, me: UserRow, sessionHash: string): Snapshot {
  const allWorkspaces = ctx.db.all<WorkspaceRow>("SELECT * FROM workspaces ORDER BY name")
  const mine = allWorkspaces.filter((w) => isMember(ctx, me.id, w))
  const mineIds = new Set(mine.map((w) => w.id))
  const userViews = users(ctx, me)
  const credentials = visibleScoped(ctx, me, "credential", ctx.db.all<CredentialRow>("SELECT * FROM credentials ORDER BY name"), mine)
  const mcpServers = visibleScoped(ctx, me, "mcp_server", ctx.db.all<McpServerRow>("SELECT * FROM mcp_servers ORDER BY name"), mine)
  const dataSourceViews = dataSources(ctx, me, mine)
  const visibleIds = new Set([...credentials.map((c) => c.row), ...mcpServers.map((m) => m.row), ...dataSourceViews].map((resource) => resource.id))
  return {
    consoleUrl: ctx.config.console.base_url.replace(/\/$/, ""),
    me: userViews.find((u) => u.id === me.id)!,
    users: userViews,
    passkeys: ctx.db
      .all<{ id: string; user_id: string; device: string | null; created: string; last_use: string | null }>(
        "SELECT id, user_id, device, created, last_use FROM passkeys WHERE user_id = ? ORDER BY created",
        me.id,
      )
      .map((p): Passkey => ({ id: p.id, userId: p.user_id, device: p.device ?? "Passkey", created: p.created, lastUse: p.last_use })),
    consoleSessions: ctx.db
      .all<{ hash: string; user_id: string; device: string | null; address: string | null; created: string; last_seen: string }>(
        "SELECT * FROM console_sessions WHERE user_id = ? AND last_seen > ? ORDER BY last_seen DESC",
        me.id,
        new Date(Date.now() - IDLE_MS).toISOString(),
      )
      .map((s): ConsoleSession => ({
        id: s.hash.slice(0, 16),
        userId: s.user_id,
        device: s.device ?? "",
        address: s.address ?? "",
        created: s.created,
        lastSeen: s.last_seen,
        current: s.hash === sessionHash,
      })),
    enrollCodes: isSysAdmin(me)
      ? ctx.db
          .all<{ code_hash: string; role: "system_admin" | "member"; created_by: string | null; expires_at: string }>(
            "SELECT * FROM enroll_codes ORDER BY expires_at",
          )
          .map((c): EnrollCode => ({ id: inviteId(c.code_hash), role: c.role, createdBy: c.created_by, expiresAt: c.expires_at }))
      : [],
    groups: groups(ctx, me),
    workspaces: (isSysAdmin(me) ? allWorkspaces : mine)
      .map((w) => workspaceView(ctx, w))
      .map((w) => ({
        ...w,
        customInstructions: mineIds.has(w.id) ? w.customInstructions : "",
        ineligibleIds: w.ineligibleIds.filter((id) => visibleIds.has(id)),
      })),
    credentials: credentials.map(({ row, readable }) => credentialView(ctx, row, readable)),
    mcpServers: mcpServers.map(({ row, readable }) => mcpServerView(ctx, row, readable)),
    dataSources: dataSourceViews,
    integrations: ctx.db.all<IntegrationRow>("SELECT * FROM integrations ORDER BY name").map((row) => integrationView(ctx, row, isSysAdmin(me))),
    triggerChannels: ctx.db
      .all<TriggerRow>("SELECT * FROM trigger_channels ORDER BY name")
      .filter((row) => isSysAdmin(me) || (row.workspace_id !== null && mineIds.has(row.workspace_id)))
      .map((row) => ({
        id: row.id,
        name: row.name,
        integrationId: row.integration_id,
        platform: row.platform,
        externalChannelId: row.external_channel_id,
        confidentiality: row.confidentiality,
        integrity: row.integrity,
        triggerMode: row.trigger_mode,
        workspaceId: row.workspace_id,
        acl: aclPrincipals(ctx, "trigger_channel", row.id),
        created: row.created,
      })),
    notificationChannels: ctx.db
      .all<ChannelRow>("SELECT * FROM notification_channels ORDER BY id")
      .filter((row) => (row.owner_kind === "user" ? row.owner_id === me.id : mine.some((w) => w.id === row.owner_id && isWorkspaceAdmin(ctx, me.id, w))))
      .map((row) => channelView(ctx, row)),
    notifications: ctx.db
      .all<{
        id: number
        workspace_id: string | null
        user_id: string
        session_id: string | null
        event_type: string
        title: string
        console_url: string
        read: number
        created: string
      }>("SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 200", me.id)
      .filter((n) => n.workspace_id === null || mineIds.has(n.workspace_id))
      .map((n): Notification => ({
        id: n.id,
        workspaceId: n.workspace_id,
        userId: n.user_id,
        sessionId: n.session_id,
        eventType: n.event_type as EventType,
        title: n.title,
        consoleUrl: n.console_url,
        read: !!n.read,
        created: n.created,
      })),
    loginVms: [...ctx.runtime.loginVms.values()]
      .filter((vm) => vm.startedByUserId === me.id)
      .map((vm) => ({
        id: vm.id,
        targetScope: vm.targetScope,
        targetCredentialId: vm.targetCredentialId,
        workspaceId: vm.workspaceId,
        expiresAt: new Date(vm.expiresAt).toISOString(),
      })),
    library: {
      customInstructions: me.custom_instructions,
      skills: ctx.db.all<UserSkillRow>("SELECT * FROM user_skills WHERE user_id = ? ORDER BY name", me.id).map(skillSummary),
    },
    sshKeys: ctx.db
      .all<SshKeyRow>(
        isSysAdmin(me) ? "SELECT * FROM user_ssh_keys ORDER BY created" : "SELECT * FROM user_ssh_keys WHERE user_id = ? ORDER BY created",
        ...(isSysAdmin(me) ? [] : [me.id]),
      )
      .map((k): SshKey => ({
        id: k.id,
        userId: k.user_id,
        name: k.name,
        type: k.public_key.split(" ")[0]!,
        fingerprint: k.fingerprint,
        created: k.created,
        lastUse: k.last_use,
      })),
    ssh: sshServerView(ctx),
    shells: shellViews(ctx, me),
    webHosting: webHosting(ctx),
    webSites: siteViews(ctx, [...mineIds]),
    webSandboxes: webSandboxViews(ctx, me),
    checkSandboxes: checkSandboxViews(ctx, me),
    serviceSettings: serviceSettings(ctx),
    services: serviceViews(ctx, [...mineIds]),
    serviceVolumes: volumeViews(ctx, [...mineIds]),
    serviceSandboxes: serviceSandboxViews(ctx, me),
    limits: {
      maxPersonalWorkspacesPerUser: ctx.config.limits.max_personal_workspaces_per_user,
      defaultWorkspaceDailyUsd: ctx.config.limits.default_workspace_daily_usd,
      defaultSessionUsd: ctx.config.limits.default_session_usd,
      defaultPlanTimeLimitMin: ctx.config.limits.default_plan_timeout_min,
      defaultExecutionTimeLimitMin: ctx.config.limits.default_execution_timeout_min,
      defaultQuotaMb: ctx.config.workspaces.default_quota_mb,
      maxUploadMb: ctx.config.workspaces.max_upload_mb,
      sshIdleMin: ctx.config.vm.shell_idle_timeout_min,
      minScheduleIntervalMin: ctx.config.limits.min_schedule_interval_min,
      minCheckIntervalMin: ctx.config.limits.min_check_interval_min,
      maxPersonalSkills: ctx.config.instructions.max_personal_skills_per_user,
    },
    uploads: ctx.db
      .all<UploadRow>("SELECT * FROM workspace_uploads ORDER BY created DESC")
      .filter((u) => mineIds.has(u.workspace_id))
      .map((u): Upload => ({
        id: u.id,
        workspaceId: u.workspace_id,
        uploadedBy: u.uploaded_by_user_id,
        filename: u.filename,
        mimeType: u.mime_type,
        sizeBytes: u.size_bytes,
        piFlagged: !!u.pi_flagged,
        created: u.created,
      })),
    sessions: ctx.db
      .all<SessionRow>(
        "SELECT * FROM sessions WHERE workspace_id IN (SELECT value FROM json_each(?)) ORDER BY updated DESC LIMIT 1000",
        JSON.stringify([...mineIds]),
      )
      .map((s) => sessionView(ctx, s)),
    approvals: ctx.db
      .all<ApprovalRow>(
        "SELECT a.* FROM approvals a JOIN sessions s ON s.id = a.session_id WHERE a.status = 'pending' AND s.workspace_id IN (SELECT value FROM json_each(?)) ORDER BY a.created",
        JSON.stringify([...mineIds]),
      )
      .flatMap((a) => approvalView(ctx, a, me) ?? []),
    schedules: ctx.db
      .all<ScheduleRow>("SELECT * FROM schedules WHERE workspace_id IN (SELECT value FROM json_each(?)) ORDER BY name", JSON.stringify([...mineIds]))
      .map(scheduleView),
    serverBlock: spendBlocked(ctx, null) as Snapshot["serverBlock"],
    ...presetsView(ctx),
    admin: isSysAdmin(me)
      ? {
          network: {
            dnsResolvers: ctx.config.network.dns_resolvers,
            internalDnsZones: ctx.config.network.internal_dns_zones,
            egressDenyCidrs: ctx.config.network.egress_deny_cidrs,
            egressAllowCidrs: ctx.config.network.egress_allow_cidrs,
          },
          globalDailyUsd: ctx.config.limits.global_daily_usd,
          spentTodayUsd: spentToday(ctx, "global"),
          paused: existsSync(ctx.paths.paused),
          providers: listProviders(ctx),
        }
      : null,
  }
}
