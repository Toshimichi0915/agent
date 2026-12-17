import type { Ctx } from "../context.ts"
import { json } from "../db/index.ts"
import type { ApprovalRow, ScheduleRow, ServiceRow, SessionRow, WebSiteRow, WorkspaceRow } from "../db/rows.ts"
import { credentialRefs } from "../services/credentials.ts"
import { relaunch as relaunchServices, serviceVmOf, stopServiceVm } from "../services/sandbox.ts"
import { relaunch, stopWebVm, webVmOf } from "../web/sandbox.ts"
import { eligible, getLabeled, getWorkspace, usable, type AclKind } from "./acl.ts"
import { enforceLoginVms } from "./loginvm.ts"
import { emit } from "./notify.ts"
import { abortSession, NON_TERMINAL_SQL, voidApproval } from "./sessions.ts"

type Ref = { kind: "credential" | "mcp_server"; id: string }

const LABELS: Record<AclKind, string> = { data_source: "Data source", credential: "Credential", mcp_server: "Connector", trigger_channel: "Chat trigger" }
const revokedError = (kind: Ref["kind"]) => (kind === "credential" ? "credential_revoked" : "resource_revoked")

const refs = (credentialIds: string[] = [], mcpServerIds: string[] = []): Ref[] => [
  ...credentialIds.map((id) => ({ kind: "credential" as const, id })),
  ...mcpServerIds.map((id) => ({ kind: "mcp_server" as const, id })),
]

export function approvalRefs(approval: Pick<ApprovalRow, "payload">): Ref[] {
  const p = json<{
    credentialIds?: string[]
    mcpServerIds?: string[]
    credentialId?: string
    mcpServerId?: string
    schedule?: { credentialIds?: string[]; mcpServerIds?: string[]; checkCredentialIds?: string[] }
    site?: { credentialIds?: string[] }
    service?: { credentialIds?: string[]; registryCredentialId?: string | null }
  }>(approval.payload)
  return [
    ...refs(p.credentialIds, p.mcpServerIds),
    ...refs(p.credentialId ? [p.credentialId] : [], p.mcpServerId ? [p.mcpServerId] : []),
    ...refs(p.schedule?.credentialIds, p.schedule?.mcpServerIds),
    ...refs(p.schedule?.checkCredentialIds),
    ...refs(p.site?.credentialIds),
    ...refs(p.service?.credentialIds),
    ...refs(p.service?.registryCredentialId ? [p.service.registryCredentialId] : []),
  ]
}

function configProblems(ctx: Ctx, w: WorkspaceRow): string[] {
  const problems: string[] = []
  const links = ctx.db.all<{ resource_kind: "data_source" | "credential" | "mcp_server"; resource_id: string }>(
    "SELECT resource_kind, resource_id FROM workspace_resources WHERE workspace_id = ? ORDER BY resource_kind, resource_id",
    w.id,
  )
  for (const link of links) {
    const resource = getLabeled(ctx, link.resource_kind, link.resource_id)
    if (!resource) problems.push(`A deleted ${LABELS[link.resource_kind].toLowerCase()} is still turned on.`)
    else if (!eligible(ctx, w, link.resource_kind, resource))
      problems.push(`${LABELS[link.resource_kind]} "${resource.name}" is no longer available to every member of this workspace.`)
  }
  for (const channel of ctx.db.all<{ id: string }>("SELECT id FROM trigger_channels WHERE workspace_id = ?", w.id)) {
    const resource = getLabeled(ctx, "trigger_channel", channel.id)!
    if (!eligible(ctx, w, "trigger_channel", resource)) problems.push(`Chat trigger "${resource.name}" is not available to every member of this workspace.`)
  }
  return problems
}

function enforceSessionResources(ctx: Ctx): void {
  for (const session of ctx.db.all<SessionRow>(`SELECT * FROM sessions WHERE ${NON_TERMINAL_SQL}`)) {
    const w = getWorkspace(ctx, session.workspace_id)
    if (!w) continue
    const unusable = (list: Ref[]) => list.find((ref) => !usable(ctx, w, ref.kind, ref.id))
    const revoked = session.mode === "execution" ? unusable(refs(json(session.approved_credential_ids), json(session.approved_mcp_server_ids))) : undefined
    if (revoked) {
      abortSession(ctx, session.id, revokedError(revoked.kind))
      emit(ctx, revokedError(revoked.kind), { workspaceId: w.id, sessionId: session.id })
      continue
    }
    const approval = ctx.db.get<ApprovalRow>("SELECT * FROM approvals WHERE session_id = ? AND status = 'pending'", session.id)
    const voided = approval && unusable(approvalRefs(approval))
    if (approval && voided) {
      const after = voidApproval(ctx, approval.id, revokedError(voided.kind))
      if (after?.status === "aborted") emit(ctx, revokedError(voided.kind), { workspaceId: w.id, sessionId: session.id })
    }
  }
}

function scheduleRevocation(ctx: Ctx, w: WorkspaceRow, schedule: ScheduleRow): "credential_revoked" | "resource_revoked" | null {
  const credentials = [...json<string[]>(schedule.credential_ids), ...json<string[]>(schedule.check_credential_ids)]
  if (credentials.some((id) => !usable(ctx, w, "credential", id))) return "credential_revoked"
  if (json<string[]>(schedule.mcp_server_ids).some((id) => !usable(ctx, w, "mcp_server", id))) return "resource_revoked"
  if (schedule.check_kind === "data_source" && (!schedule.check_data_source_id || !usable(ctx, w, "data_source", schedule.check_data_source_id)))
    return "resource_revoked"
  return null
}

function revokeSchedules(ctx: Ctx): void {
  for (const schedule of ctx.db.all<ScheduleRow>("SELECT * FROM schedules WHERE enabled = 1")) {
    const w = getWorkspace(ctx, schedule.workspace_id)
    const error = w && scheduleRevocation(ctx, w, schedule)
    if (!w || !error) continue
    ctx.db.run("UPDATE schedules SET enabled = 0, revision = revision + 1, last_error = ? WHERE id = ?", error, schedule.id)
    emit(ctx, error, { workspaceId: w.id, schedule: { id: schedule.id, name: schedule.name, lastCheckStatus: schedule.last_check_status } })
    ctx.db.after(() => ctx.runtime.cancelScheduleCheck(schedule.id))
  }
}

function revokeSiteCredentials(ctx: Ctx): void {
  const affected = new Set<string>()
  for (const site of ctx.db.all<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE enabled = 1")) {
    const w = getWorkspace(ctx, site.workspace_id)
    if (!w || json<string[]>(site.credential_ids).every((id) => usable(ctx, w, "credential", id))) continue
    ctx.db.run("UPDATE workspace_web_sites SET enabled = 0, last_error = 'credential_revoked', updated = ? WHERE id = ?", new Date().toISOString(), site.id)
    emit(ctx, "credential_revoked", { workspaceId: w.id })
    affected.add(w.id)
  }
  for (const workspaceId of affected) {
    ctx.db.after(() => {
      if (!webVmOf(ctx, workspaceId)?.handle) return
      void stopWebVm(ctx, workspaceId, null)
      void relaunch(ctx, workspaceId)
    })
  }
}

function revokeServiceCredentials(ctx: Ctx): void {
  const affected = new Set<string>()
  for (const service of ctx.db.all<ServiceRow>("SELECT * FROM workspace_services WHERE enabled = 1")) {
    const w = getWorkspace(ctx, service.workspace_id)
    if (!w || credentialRefs(service).every((id) => usable(ctx, w, "credential", id))) continue
    ctx.db.run(
      "UPDATE workspace_services SET enabled = 0, revision = revision + 1, last_error = 'credential_revoked', updated = ? WHERE id = ?",
      new Date().toISOString(),
      service.id,
    )
    emit(ctx, "credential_revoked", { workspaceId: w.id, service: service.name, serviceError: "credential_revoked" })
    affected.add(w.id)
  }
  for (const workspaceId of affected) {
    ctx.db.after(() => {
      const state = serviceVmOf(ctx, workspaceId)
      if (!state?.handle || (state.status !== "running" && state.status !== "starting")) return
      void stopServiceVm(ctx, workspaceId, null)
      void relaunchServices(ctx, workspaceId)
    })
  }
}

export function revalidate(ctx: Ctx): void {
  ctx.db.tx(() => {
    for (const w of ctx.db.all<WorkspaceRow>("SELECT * FROM workspaces")) {
      const problems = configProblems(ctx, w)
      const reason = problems.length ? problems.join("\n") : null
      if (reason === w.config_invalid_reason) continue
      ctx.db.run("UPDATE workspaces SET config_invalid = ?, config_invalid_reason = ? WHERE id = ?", problems.length ? 1 : 0, reason, w.id)
      if (problems.length && !w.config_invalid) emit(ctx, "workspace_config_invalid", { workspaceId: w.id })
    }
    enforceSessionResources(ctx)
    enforceLoginVms(ctx)
    revokeSiteCredentials(ctx)
    revokeServiceCredentials(ctx)
    revokeSchedules(ctx)
  })
}
