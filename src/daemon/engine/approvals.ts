import type { WebSiteInput } from "../../shared/api.ts"
import { changedKeys, differs, proposedSettings } from "../../shared/changes.ts"
import { capText } from "../../shared/exec.ts"
import type { ApprovalEdits, ApprovalPayload, ApprovalRecord, EventType, SafetyReason, Settings, WebSiteProposal, WebSiteSpec } from "../../shared/model.ts"
import { cleanSpec, serviceAddresses, serviceSpecOf } from "../../shared/services.ts"
import { ADMIN_APPROVES } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { recordAccess } from "../core/access.ts"
import { accessibleWorkspace, getLabeled, getWorkspace, isWorkspaceAdmin } from "../core/acl.ts"
import { closeApproval, describeRequest } from "../core/approval-records.ts"
import { admitWorkspaceVm } from "../core/disk.ts"
import { eligibleApprovers, emit } from "../core/notify.ts"
import { piFlagged } from "../core/pi.ts"
import { appendEvent, evictSession, getSession, sweepSubagents } from "../core/sessions.ts"
import { capMessage, capReached, spendBlocked } from "../core/usage.ts"
import { newId, nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { ApprovalKind, ApprovalRow, SessionRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, conflict, forbidden, invalid, notFound } from "../errors.ts"
import { stateAfterChange } from "../services/sandbox.ts"
import { addService, changeService, getService, requireServices, serviceSettingsOf, type ServiceInput } from "../services/services.ts"
import { siteUrl } from "../web/auth.ts"
import { addSite, changeSite, getSite, normalizeCwd, requireHosting, siteSettings, siteView } from "../web/sites.ts"
import { DENIAL, safetyReasons } from "./classifier.ts"
import { fieldName, hideWorkspaceSecrets, scheduleItem, serviceItem, siteItem } from "./listings.ts"
import { assertMountable, MAX_PLAN_BYTES } from "./mounts.ts"
import { activeRun, changeSchedule, getSchedule, insertSchedule, scheduleSettings, type ScheduleInput } from "./schedules.ts"
import { hideSecretsOf, scrubberOf } from "./scrub.ts"
import { sourcesRead } from "./views.ts"

export type Decision = {
  decision: "approve" | "reject"
  reason?: string
  planMd?: string
  prompt?: string
  credentialIds?: string[]
  mcpServerIds?: string[]
  schedule?: ScheduleInput
  site?: WebSiteInput & { enabled?: boolean }
  siteEnabled?: boolean
  swapSiteId?: string
  service?: ServiceInput & { enabled?: boolean }
}

type Applied = { edits: ApprovalEdits; result: object } & Pick<ApprovalRecord, "schedule" | "site" | "siteOff" | "service">

const NEEDED: Record<ApprovalKind, EventType> = {
  plan_to_execution: "plan_approval_needed",
  add_credential: "credential_approval_needed",
  add_mcp_server: "mcp_approval_needed",
  rollback_to_plan: "rollback_approval_needed",
  schedule_register: "schedule_approval_needed",
  schedule_update: "schedule_approval_needed",
  web_site_register: "web_site_approval_needed",
  web_site_update: "web_site_approval_needed",
  service_register: "service_approval_needed",
  service_update: "service_approval_needed",
  classifier_override: "classifier_halted",
}
const LEFT_OFF = "The approver saved the app turned off, so it isn't running and its address doesn't work. A Workspace Admin can turn it on under Web apps."
const DENY_CAP_EXTENSION = 5
const PRIVILEGES: SafetyReason[] = ["credentials", "connectors", "workspace_network", "server_network"]
const TOOL: Partial<Record<ApprovalKind, string>> = {
  plan_to_execution: "submit_plan",
  add_credential: "request_credential",
  add_mcp_server: "request_mcp_server",
  rollback_to_plan: "request_plan_rollback",
  schedule_register: "request_schedule",
  schedule_update: "request_schedule_update",
  web_site_register: "request_web_site",
  web_site_update: "request_web_site_update",
  service_register: "request_service",
  service_update: "request_service_update",
}

export function openApproval(ctx: Ctx, session: SessionRow, kind: ApprovalKind, payload: ApprovalPayload): string {
  return ctx.db.tx(() => {
    const id = newId("a")
    const status = kind === "classifier_override" ? "classifier_halted" : "awaiting_approval"
    const paused = ctx.db.run("UPDATE sessions SET status = ?, updated = ? WHERE id = ? AND status = 'running'", status, nowIso(), session.id)
    if (!paused.changes) throw new Error("The session is no longer running.")
    const record: ApprovalRecord = describeRequest(ctx, payload, getWorkspace(ctx, session.workspace_id))
    if (kind !== "rollback_to_plan" && kind !== "classifier_override") record.read = sourcesRead(ctx, session)
    const scrubbed = (value: object) => JSON.stringify(scrubberOf(ctx, session.id).scrub(value))
    ctx.db.run(
      "INSERT INTO approvals (id, kind, session_id, requested_by_user_id, payload, status, created, record) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
      id,
      kind,
      session.id,
      session.current_actor_user_id,
      scrubbed(payload),
      nowIso(),
      scrubbed(record),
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

function siteEdits(proposal: WebSiteProposal, site: Settings<WebSiteSpec>, typedAddress: boolean): ApprovalEdits {
  const asked: Settings<WebSiteSpec> = {
    ...proposal,
    enabled: site.enabled,
    cacheMode: proposal.cacheMode ?? "static_assets",
    name: proposal.name.trim(),
    cwd: normalizeCwd(proposal.cwd),
    subdomain: proposal.subdomain || typedAddress ? proposal.subdomain : site.subdomain,
  }
  const changed = changedKeys(asked, site)
  return changed.length ? { site: changed } : {}
}

function compareChange<T extends object>(asked: T, before: T, after: T) {
  const changed = changedKeys(before, after)
  const edited = changedKeys(asked, after)
  return {
    edited: edited.length ? edited : undefined,
    summary: {
      changed_fields: changed.map((key) => fieldName(String(key))),
      ...(edited.length ? { admin_edited: true } : {}),
      ...(changed.length ? {} : { unchanged: true }),
    },
  }
}

function approverEdits(payload: ApprovalPayload, input: Decision): ApprovalEdits {
  const edits: ApprovalEdits = {}
  if (payload.planMd !== undefined) {
    const planMd = input.planMd?.trim()
    if (planMd !== undefined && planMd !== payload.planMd.trim()) edits.planMd = planMd
    if (input.credentialIds && differs(payload.credentialIds ?? [], input.credentialIds)) edits.credentialIds = input.credentialIds
    if (input.mcpServerIds && differs(payload.mcpServerIds ?? [], input.mcpServerIds)) edits.mcpServerIds = input.mcpServerIds
  }
  const { schedule } = payload
  if (schedule && schedule.mode !== "script" && input.prompt !== undefined && input.prompt.trim() !== schedule.prompt.trim()) edits.prompt = input.prompt
  return edits
}

export async function decideApproval(ctx: Ctx, actor: UserRow, approvalId: string, input: Decision, abortActive = false): Promise<void> {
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
  const siteEnabled = input.siteEnabled ?? true
  const requireApprover = (w: WorkspaceRow) => {
    if (approve && kind in ADMIN_APPROVES && !isWorkspaceAdmin(ctx, actor.id, w))
      throw forbidden(`Only a Workspace Admin can approve ${ADMIN_APPROVES[kind]}. You can still reject it.`)
  }
  requireApprover(first.w)
  const forSite = kind === "web_site_register" || kind === "web_site_update"
  const forService = kind === "service_register" || kind === "service_update"
  if (forSite && approve) requireHosting(ctx)
  if (forService && approve) requireServices(ctx)
  if (kind === "plan_to_execution" && !approve && !reason) throw invalid("Say what should change so the agent can revise the plan.")
  const block = kind === "plan_to_execution" && (approve || first.session.is_scheduled) ? spendBlocked(ctx, first.w.id) : null
  if (block)
    throw new ApiError(
      409,
      "limit_reached",
      `The plan was not ${approve ? "approved" : "sent back"}, because the agent can't start right now. ${capMessage(block)}`,
    )
  const cap = approve && kind.endsWith("_update") ? capReached(ctx, first.session) : null
  if (cap) throw new ApiError(409, "limit_reached", `The change was not made, because the agent can't continue right now. ${capMessage(cap)}`)
  await admitWorkspaceVm(ctx, first.w)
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

  const commit = (applied?: Applied) => {
    const { approval, session, w, payload } = load()
    requireApprover(w)
    const now = nowIso()
    const answer = (output: string, isError = false) =>
      appendEvent(ctx, session, "tool_result", { callId: payload.callId, name: TOOL[kind] ?? payload.toolName, output, isError })
    const { edits, result, ...settings } = applied ?? { edits: approve ? approverEdits(payload, input) : {} }
    closeApproval(ctx, session, approval, { status: approve ? "approved" : "rejected", decidedBy: actor.id, reason, edits, ...settings })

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
    } else if (kind === "schedule_register") {
      const proposal = payload.schedule!
      const scheduleId = insertSchedule(ctx, w, actor.id, {
        ...proposal,
        prompt: input.prompt ?? proposal.prompt,
        credentialIds: payload.credentialIds ?? [],
        mcpServerIds: payload.mcpServerIds ?? [],
        enabled: true,
      })
      const created = getSchedule(ctx, scheduleId)!
      answer(`Approved. The schedule "${created.name}" was created; its first run is at ${created.next_fire_at}.`)
    } else if (result) {
      answer(capText(JSON.stringify(hideWorkspaceSecrets(ctx, w, result), null, 2)))
    } else {
      answer("Rollback approved.")
      rollbackToPlan(ctx, session, { text: payload.reason ?? "", flagged: rollbackFlagged })
    }
    ctx.db.run("UPDATE sessions SET status = 'queued', updated = ? WHERE id = ?", now, session.id)
    ctx.db.after(() => ctx.runtime.dispatch(session.id))
  }
  const requireSameRevision = (revision: number) => {
    const { payload } = load()
    if ((payload.schedule ?? payload.site ?? payload.service)!.target!.revision !== revision)
      throw conflict("These settings were changed after the agent asked, so this request no longer fits them. Reject it; the agent can then ask again.")
  }
  const { schedule, site, service } = first.payload
  if (approve && kind === "web_site_register") {
    const spec: WebSiteInput = input.site ?? site!
    if (spec.credentialIds.some((id) => !site!.credentialIds.includes(id))) throw invalid("Only credentials the agent asked for can be attached here.")
    await addSite(ctx, first.w, actor, spec, { enabled: siteEnabled, swapSiteId: input.swapSiteId }, (id) => {
      const row = getSite(ctx, id)!
      const added = siteSettings(row)
      commit({
        site: added,
        ...(!siteEnabled && { siteOff: true }),
        edits: siteEdits(site!, added, !!input.site?.subdomain),
        result: { site_id: id, name: row.name, url: siteUrl(ctx, row), ...(siteEnabled ? { status: "starting" } : { status: "off", note: LEFT_OFF }) },
      })
    })
  } else if (approve && kind === "service_register") {
    await addService(ctx, first.w, actor.id, input.service ?? service!, true, (id) => {
      const added = cleanSpec(serviceSpecOf(input.service ?? service!))
      const edited = changedKeys(cleanSpec(serviceSpecOf(service!)), added)
      commit({
        service: added,
        edits: edited.length ? { service: edited } : {},
        result: { service_id: id, name: added.name, addresses: serviceAddresses(added), status: "starting" },
      })
    })
  } else if (approve && kind === "web_site_update") {
    const { id } = site!.target!
    const row = getSite(ctx, id)
    if (!row) throw notFound("App")
    const asked = proposedSettings(siteSettings(row), site!)
    await changeSite(
      ctx,
      actor,
      first.w,
      row,
      { ...asked, ...input.site, swapSiteId: input.swapSiteId },
      {
        requireSameRevision,
        decided: (before, after) => {
          const { edited, summary } = compareChange(asked, before, after)
          const live = getSite(ctx, id)!
          const restarts =
            !before.enabled ||
            (!!siteView(ctx, live).process && (["port", "command", "cwd", "credentialIds"] as const).some((key) => differs(before[key], after[key])))
          commit({ site: after, edits: { site: edited }, result: { ...siteItem(ctx, first.w, live, restarts ? "starting" : undefined), ...summary } })
        },
      },
    )
  } else if (approve && kind === "service_update") {
    const { id } = service!.target!
    const row = getService(ctx, id)
    if (!row) throw notFound("Service")
    const asked = proposedSettings(serviceSettingsOf(ctx, row), service!)
    await changeService(
      ctx,
      first.w,
      row,
      actor.id,
      { ...asked, ...input.service },
      {
        requireSameRevision,
        decided: (before, after) => {
          const { edited, summary } = compareChange(asked, before, after)
          const live = getService(ctx, id)!
          const next = stateAfterChange(ctx, live) ?? (before.enabled ? undefined : "starting")
          commit({ service: after, edits: { service: edited }, result: { ...serviceItem(ctx, first.w, live, next), ...summary } })
        },
      },
    )
  } else if (approve && kind === "schedule_update") {
    ctx.db.tx(() => {
      const { id } = schedule!.target!
      const row = getSchedule(ctx, id)
      if (!row) throw notFound("Schedule")
      const asked = proposedSettings(scheduleSettings(row), schedule!)
      const running = activeRun(ctx, row)?.id
      changeSchedule(ctx, load().w, row, { ...asked, ...input.schedule }, abortActive, {
        requireSameRevision,
        decided: (before, after) => {
          const { edited, summary } = compareChange(asked, before, after)
          const aborted = running && before.mode !== "script" && after.mode === "script" ? { aborted_session_id: running } : {}
          commit({ schedule: after, edits: { schedule: edited }, result: { ...scheduleItem(ctx, first.w, getSchedule(ctx, id)!), ...summary, ...aborted } })
        },
      })
    })
  } else ctx.db.tx(() => commit())
}
