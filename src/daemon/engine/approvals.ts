import type { WebSiteInput } from "../../shared/api.ts"
import type { ApprovalPayload, EventType, SafetyReason } from "../../shared/model.ts"
import { serviceAddresses } from "../../shared/services.ts"
import type { Ctx } from "../context.ts"
import { recordAccess } from "../core/access.ts"
import { accessibleWorkspace, getLabeled, getWorkspace, isWorkspaceAdmin } from "../core/acl.ts"
import { admitWorkspaceVm } from "../core/disk.ts"
import { eligibleApprovers, emit } from "../core/notify.ts"
import { piFlagged } from "../core/pi.ts"
import { appendEvent, evictSession, getSession, sweepSubagents } from "../core/sessions.ts"
import { capMessage, spendBlocked } from "../core/usage.ts"
import { newId, nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { ApprovalKind, ApprovalRow, SessionRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, conflict, forbidden, invalid, notFound } from "../errors.ts"
import { addService, getService, requireServices, type ServiceInput } from "../services/services.ts"
import { siteUrl } from "../web/auth.ts"
import { addSite, requireHosting } from "../web/sites.ts"
import { DENIAL, safetyReasons } from "./classifier.ts"
import { assertMountable, MAX_PLAN_BYTES } from "./mounts.ts"
import { getSchedule, insertSchedule, rewriteSchedule } from "./schedules.ts"
import { hideSecretsOf, scrubberOf } from "./scrub.ts"

export type Decision = {
  decision: "approve" | "reject"
  reason?: string
  planMd?: string
  prompt?: string
  credentialIds?: string[]
  mcpServerIds?: string[]
  site?: WebSiteInput
  service?: ServiceInput
}

const NEEDED: Record<ApprovalKind, EventType> = {
  plan_to_execution: "plan_approval_needed",
  add_credential: "credential_approval_needed",
  add_mcp_server: "mcp_approval_needed",
  rollback_to_plan: "rollback_approval_needed",
  schedule_register: "schedule_approval_needed",
  web_site_register: "web_site_approval_needed",
  service_register: "service_approval_needed",
  classifier_override: "classifier_halted",
}
const ADMIN_APPROVES: Partial<Record<ApprovalKind, string>> = {
  schedule_register: "a schedule",
  web_site_register: "hosting a web app",
  service_register: "adding a service",
}
const DENY_CAP_EXTENSION = 5
const PRIVILEGES: SafetyReason[] = ["credentials", "connectors", "workspace_network", "server_network"]
const TOOL: Partial<Record<ApprovalKind, string>> = {
  plan_to_execution: "submit_plan",
  add_credential: "request_credential",
  add_mcp_server: "request_mcp_server",
  rollback_to_plan: "request_plan_rollback",
  schedule_register: "request_schedule",
  web_site_register: "request_web_site",
  service_register: "request_service",
}

export function openApproval(ctx: Ctx, session: SessionRow, kind: ApprovalKind, payload: ApprovalPayload): string {
  return ctx.db.tx(() => {
    const id = newId("a")
    const status = kind === "classifier_override" ? "classifier_halted" : "awaiting_approval"
    const paused = ctx.db.run("UPDATE sessions SET status = ?, updated = ? WHERE id = ? AND status = 'running'", status, nowIso(), session.id)
    if (!paused.changes) throw new Error("The session is no longer running.")
    ctx.db.run(
      "INSERT INTO approvals (id, kind, session_id, requested_by_user_id, payload, status, created) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
      id,
      kind,
      session.id,
      session.current_actor_user_id,
      JSON.stringify(scrubberOf(ctx, session.id).scrub(payload)),
      nowIso(),
    )
    emit(ctx, NEEDED[kind], { workspaceId: session.workspace_id, sessionId: session.id })
    if (kind === "plan_to_execution") evictSession(ctx, session.id, { closeMcp: false })
    return id
  })
}

export function rollbackToPlan(ctx: Ctx, session: SessionRow, by: { userId: string } | { text: string; flagged: boolean }): void {
  ctx.db.tx(() => {
    const live = getSession(ctx, session.id) ?? session
    const w = getWorkspace(ctx, live.workspace_id)
    const secretIds = [...json<string[]>(live.approved_credential_ids), ...json<string[]>(live.approved_mcp_server_ids)]
    if (secretIds.length) hideSecretsOf(ctx, session.id, secretIds)
    if ("text" in by) recordAccess(ctx, session.id, { kind: "rollback", ref: "agent", confidentiality: "PUBLIC", integrity: "TAINTED", piFlagged: by.flagged })
    if (w && safetyReasons(ctx, live, w).some((reason) => PRIVILEGES.includes(reason))) {
      recordAccess(ctx, session.id, { kind: "rollback", ref: "privileged", confidentiality: "PRIVATE", integrity: "CLEAN" })
    }
    sweepSubagents(ctx, session.id, { status: "cancelled", error: "phase_changed" }, { deliverAll: true })
    appendEvent(ctx, { id: session.id, mode: "plan" }, "mode_transition", {
      from: "execution",
      to: "plan",
      phaseReset: true,
      ...("text" in by ? { reason: by.text, piFlagged: by.flagged } : { userId: by.userId }),
    })
    ctx.db.run(
      "UPDATE sessions SET mode = 'plan', approved_plan_md = NULL, approved_credential_ids = '[]', approved_mcp_server_ids = '[]', classifier_consecutive_denies = 0, updated = ? WHERE id = ?",
      nowIso(),
      session.id,
    )
    evictSession(ctx, session.id, { closeMcp: true })
    ctx.db.after(() => ctx.runtime.clearWebCache(session.id))
  })
}

function subset(requested: string[] | undefined, chosen: string[] | undefined): string[] {
  const allowed = requested ?? []
  if (chosen?.some((id) => !allowed.includes(id))) throw invalid("Only resources the plan asked for can be approved here.")
  return chosen ?? allowed
}

export async function decideApproval(ctx: Ctx, actor: UserRow, approvalId: string, input: Decision): Promise<void> {
  const load = () => {
    const approval = ctx.db.get<ApprovalRow>("SELECT * FROM approvals WHERE id = ?", approvalId)
    const session = approval && getSession(ctx, approval.session_id)
    if (!approval || !session) throw notFound("Approval")
    const w = accessibleWorkspace(ctx, actor, session.workspace_id)
    if (approval.status !== "pending") throw conflict("This request was already decided.")
    if (!eligibleApprovers(ctx, w, session).includes(actor.id))
      throw forbidden("This request has to be decided by the person driving the session or a Workspace Admin.")
    return { approval, session, w, payload: json<ApprovalPayload>(approval.payload) }
  }
  const first = load()
  const kind = first.approval.kind
  const approve = input.decision === "approve"
  const reason = input.reason?.trim() ?? ""
  const requireApprover = (w: WorkspaceRow) => {
    if (approve && kind in ADMIN_APPROVES && !isWorkspaceAdmin(ctx, actor.id, w))
      throw forbidden(`Only a Workspace Admin can approve ${ADMIN_APPROVES[kind]}. You can still reject it.`)
  }
  requireApprover(first.w)
  if (kind === "web_site_register" && approve) requireHosting(ctx)
  if (kind === "service_register" && approve) requireServices(ctx)
  if (kind === "plan_to_execution" && !approve && !reason) throw invalid("Say what should change so the agent can revise the plan.")
  const block = kind === "plan_to_execution" && (approve || first.session.is_scheduled) ? spendBlocked(ctx, first.w.id) : null
  if (block)
    throw new ApiError(
      409,
      "limit_reached",
      `The plan was not ${approve ? "approved" : "sent back"}, because the agent can't start right now. ${capMessage(block)}`,
    )
  const startsSandbox = kind === "web_site_register" || kind === "service_register"
  if (!startsSandbox) await admitWorkspaceVm(ctx, first.w)
  const rollbackFlagged =
    approve && kind === "rollback_to_plan"
      ? await piFlagged(ctx, {
          workspaceId: first.w.id,
          sessionId: first.session.id,
          source: "the agent's rollback reason",
          text: first.payload.reason ?? "",
          integrity: "TAINTED",
        })
      : false

  const commit = (createdId?: string) => {
    const { approval, session, w, payload } = load()
    requireApprover(w)
    const now = nowIso()
    const answer = (output: string, isError = false) =>
      appendEvent(ctx, session, "tool_result", { callId: payload.callId, name: TOOL[kind] ?? payload.toolName, output, isError })
    ctx.db.run(
      "UPDATE approvals SET status = ?, decided_by_user_id = ?, reason = ?, decided_at = ? WHERE id = ?",
      approve ? "approved" : "rejected",
      actor.id,
      reason || null,
      now,
      approval.id,
    )

    if (kind === "classifier_override") {
      if (approve) {
        appendEvent(ctx, session, "classifier_decision", {
          callId: payload.callId,
          name: payload.toolName,
          args: payload.args,
          override: "allow_once",
          userId: actor.id,
        })
        ctx.db.run(
          "UPDATE sessions SET classifier_consecutive_denies = 0, classifier_deny_cap = classifier_deny_cap + ? WHERE id = ?",
          DENY_CAP_EXTENSION,
          session.id,
        )
      } else {
        answer(DENIAL, true)
        ctx.db.run("UPDATE sessions SET classifier_consecutive_denies = 0 WHERE id = ?", session.id)
      }
    } else if (!approve) {
      if (kind === "plan_to_execution") {
        answer("Plan rejected by user", true)
        appendEvent(ctx, session, "user_msg", { text: reason, userId: actor.id })
      } else {
        answer(`Rejected by the user${reason ? `: ${reason}` : "."}`, true)
      }
    } else if (kind === "plan_to_execution") {
      const planMd = (input.planMd ?? payload.planMd ?? "").trim()
      if (!planMd) throw invalid("The plan can't be empty.")
      if (Buffer.byteLength(planMd) > MAX_PLAN_BYTES) throw invalid("Plans can be up to 32 KB.")
      const credentialIds = subset(payload.credentialIds, input.credentialIds)
      const mcpServerIds = subset(payload.mcpServerIds, input.mcpServerIds)
      assertMountable(ctx, w, credentialIds, mcpServerIds)
      answer("Plan approved.")
      sweepSubagents(ctx, session.id, { status: "cancelled", error: "phase_changed" }, { deliverAll: true })
      appendEvent(ctx, { id: session.id, mode: "execution" }, "mode_transition", { from: "plan", to: "execution", phaseReset: true })
      ctx.db.run(
        "UPDATE sessions SET mode = 'execution', approved_plan_md = ?, approved_credential_ids = ?, approved_mcp_server_ids = ?, classifier_consecutive_denies = 0 WHERE id = ?",
        planMd,
        JSON.stringify(credentialIds),
        JSON.stringify(mcpServerIds),
        session.id,
      )
      ctx.db.after(() => ctx.runtime.clearWebCache(session.id))
    } else if (kind === "add_credential") {
      const mounted = [...json<string[]>(session.approved_credential_ids), payload.credentialId!]
      assertMountable(ctx, w, mounted, [])
      ctx.db.run("UPDATE sessions SET approved_credential_ids = ? WHERE id = ?", JSON.stringify(mounted), session.id)
      answer(`Approved. Credential "${getLabeled(ctx, "credential", payload.credentialId!)!.name}" is now available.`)
    } else if (kind === "add_mcp_server") {
      assertMountable(ctx, w, [], [payload.mcpServerId!])
      ctx.db.run(
        "UPDATE sessions SET approved_mcp_server_ids = ? WHERE id = ?",
        JSON.stringify([...json<string[]>(session.approved_mcp_server_ids), payload.mcpServerId!]),
        session.id,
      )
      const name = getLabeled(ctx, "mcp_server", payload.mcpServerId!)!.name
      answer(`Approved. Connector "${name}" is connected; its tools are named mcp__${name}__<tool>.`)
    } else if (kind === "web_site_register") {
      const site = ctx.db.get<{ name: string; subdomain: string }>("SELECT name, subdomain FROM workspace_web_sites WHERE id = ?", createdId!)!
      answer(JSON.stringify({ site_id: createdId, name: site.name, url: siteUrl(ctx, site), status: "starting" }))
    } else if (kind === "service_register") {
      const service = getService(ctx, createdId!)!
      const addresses = serviceAddresses({ name: service.name, ports: json(service.ports) })
      answer(JSON.stringify({ service_id: service.id, name: service.name, addresses, status: "starting" }))
    } else if (kind === "schedule_register") {
      const proposal = payload.schedule!
      const settings = {
        ...proposal,
        prompt: input.prompt ?? proposal.prompt,
        credentialIds: payload.credentialIds ?? [],
        mcpServerIds: payload.mcpServerIds ?? [],
      }
      if (proposal.scheduleId) {
        const current = getSchedule(ctx, proposal.scheduleId)
        if (current?.workspace_id !== w.id)
          throw conflict("The schedule this request would change has been deleted. Reject the request; the agent can then ask for a new schedule.")
        rewriteSchedule(ctx, w, current.id, { ...settings, enabled: !!current.enabled })
        const changed = getSchedule(ctx, current.id)!
        answer(
          `Approved. The schedule "${changed.name}" was changed; ${changed.enabled ? `its next run is at ${changed.next_fire_at}` : "it is switched off, so it won't run until a Workspace Admin switches it on in Schedules"}.`,
        )
      } else {
        const scheduleId = insertSchedule(ctx, w, actor.id, { ...settings, enabled: true })
        const created = getSchedule(ctx, scheduleId)!
        answer(`Approved. The schedule "${created.name}" was created; its first run is at ${created.next_fire_at}.`)
      }
    } else {
      answer("Rollback approved.")
      rollbackToPlan(ctx, session, { text: payload.reason ?? "", flagged: rollbackFlagged })
    }
    ctx.db.run("UPDATE sessions SET status = 'queued', updated = ? WHERE id = ?", now, session.id)
    ctx.db.after(() => ctx.runtime.dispatch(session.id))
  }
  if (!startsSandbox || !approve) return ctx.db.tx(() => commit())
  if (kind === "service_register") {
    await addService(ctx, first.w, actor.id, input.service ?? first.payload.service!, true, commit)
    return
  }
  const proposal = first.payload.site!
  const spec: WebSiteInput = input.site ?? proposal
  if (spec.credentialIds.some((id) => !proposal.credentialIds.includes(id))) throw invalid("Only credentials the agent asked for can be attached here.")
  await addSite(ctx, first.w, actor.id, spec, true, commit)
}
