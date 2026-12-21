import type {
  Approval,
  ApprovalPayload,
  ApprovalRecord,
  EventKind,
  EventPayload,
  Session,
  SessionAccess,
  SessionContext,
  SessionDetail,
} from "../../shared/model.ts"
import { readSources } from "../../shared/sources.ts"
import { ADMIN_APPROVES } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { accessibleWorkspace, getLabeled, getWorkspace, isWorkspaceAdmin, memberWorkspaces, visibility } from "../core/acl.ts"
import { describeRequest, everyMemberMaySee } from "../core/approval-records.ts"
import { eligibleApprovers } from "../core/notify.ts"
import { getSession, timeLimitMin } from "../core/sessions.ts"
import { json } from "../db/index.ts"
import type { ApprovalRow, PendingMessageRow, SessionRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { notFound } from "../errors.ts"
import { fromChatOnly, safetyReasons } from "./classifier.ts"
import { currentSnapshot, phaseStart } from "./instructions.ts"
import { CHECK_DEFAULTS, getSchedule, scheduleSettings } from "./schedules.ts"
import { runsOf } from "./subagents.ts"

const MAX_EVENTS = 500
const MAX_EVENT_BYTES = 2 * 1024 * 1024
const SOURCE_TABLES: Partial<Record<SessionAccess["kind"], string>> = {
  data_source: "data_sources",
  trigger_channel: "trigger_channels",
  mcp: "mcp_servers",
  upload: "workspace_uploads",
  web_logs: "workspace_web_sites",
  service_logs: "workspace_services",
  schedule_check: "schedules",
  schedule_logs: "schedules",
}

function payloadOf(ctx: Ctx, row: ApprovalRow): ApprovalPayload {
  const payload = json<ApprovalPayload>(row.payload)
  if (!payload.schedule) return payload
  const { schedule } = payload
  const { target } = schedule
  const live = target && !target.before && row.status === "pending" ? getSchedule(ctx, target.id) : undefined
  return {
    ...payload,
    schedule: {
      ...(live ? scheduleSettings(live) : CHECK_DEFAULTS),
      ...schedule,
      credentialIds: schedule.credentialIds ?? payload.credentialIds ?? [],
      mcpServerIds: schedule.mcpServerIds ?? payload.mcpServerIds ?? [],
      ...(live && { target: { ...target!, before: scheduleSettings(live) } }),
    },
  }
}

export function sessionView(ctx: Ctx, row: SessionRow): Session {
  const w = getWorkspace(ctx, row.workspace_id)
  const started = ctx.runtime.turns.get(row.id)?.started
  const dirty = ctx.db.get("SELECT 1 FROM session_accesses WHERE session_id = ? AND (confidentiality = 'PRIVATE' OR integrity = 'TAINTED')", row.id)
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    initiatorUserId: row.initiator_user_id,
    currentActorUserId: row.current_actor_user_id,
    triggerChannelId: row.trigger_channel_id,
    scheduleId: row.schedule_id,
    isScheduled: !!row.is_scheduled,
    entryMode: row.entry_mode,
    mode: row.mode,
    status: row.status,
    title: row.title,
    workspaceRead: !!row.workspace_read,
    approvedPlanMd: row.approved_plan_md,
    approvedCredentialIds: json<string[]>(row.approved_credential_ids),
    approvedMcpServerIds: json<string[]>(row.approved_mcp_server_ids),
    budgetUsd: row.budget_usd,
    usageUsd: row.usage_usd,
    ownTimeLimitMin: row.max_runtime_min,
    timeLimitMin: timeLimitMin(ctx, row, w),
    activeRuntimeS: row.active_runtime_s,
    runStarted: started && row.status === "running" ? new Date(started).toISOString() : null,
    error: row.error,
    created: row.created,
    updated: row.updated,
    closed: row.closed,
    queueReason: row.status === "queued" ? (ctx.runtime.queueReasons.get(row.id) ?? null) : null,
    vmWarm: !!ctx.runtime.sessionVms.get(row.id)?.vm,
    schedulePrompt: row.schedule_prompt,
    cwd: row.cwd,
    activeSubagents: ctx.runtime.activeSubagents(row.id),
    reportAt: ((at) => (at ? new Date(at).toISOString() : null))(ctx.runtime.reportTimers.get(row.id)?.at),
    ...safety(ctx, row, w),
    clean: !dirty,
  }
}

function safety(ctx: Ctx, row: SessionRow, w: WorkspaceRow | undefined): Pick<Session, "safety" | "safetyReasons"> {
  if (row.mode === "plan" && fromChatOnly(ctx, row)) return { safety: "web_restricted", safetyReasons: [] }
  const reasons = w ? safetyReasons(ctx, row, w) : []
  return { safety: reasons.length ? "on" : "off", safetyReasons: reasons }
}

const hideNames = (accesses: SessionAccess[], maySee: (kind: "data_source" | "mcp_server" | "trigger_channel", id: string) => boolean) =>
  accesses.map((a) => {
    const kind = a.kind === "mcp" ? "mcp_server" : a.kind
    return (kind === "data_source" || kind === "mcp_server" || kind === "trigger_channel") && !maySee(kind, a.ref) ? { ...a, label: "(restricted)" } : a
  })

function recordViewer(ctx: Ctx, me: UserRow): (row: ApprovalRow) => ApprovalRecord {
  const mine = memberWorkspaces(ctx, me.id)
  const seen = new Map<string, ReturnType<typeof visibility>>()
  const shown = (kind: ApprovalRecord["items"][number]["kind"], id: string) => {
    if (!seen.has(id)) {
      const labeled = kind !== "web_site" && kind !== "volume" && getLabeled(ctx, kind, id)
      seen.set(id, labeled ? visibility(ctx, me, kind, labeled, mine) : "full")
    }
    return seen.get(id)!
  }
  return (row) => {
    const record = row.record ? json<ApprovalRecord>(row.record) : { ...describeRequest(ctx, json(row.payload)), incomplete: true }
    return {
      ...record,
      items: record.items.flatMap((item) => {
        const access = shown(item.kind, item.id)
        return access === "full" ? [item] : access === "name" ? [{ ...item, description: "", detail: "" }] : []
      }),
      read: record.read && {
        ...record.read,
        accesses: hideNames(record.read.accesses, (kind, id) => kind === "trigger_channel" || shown(kind, id) !== "none"),
      },
    }
  }
}

export function approvalViewer(ctx: Ctx, me: UserRow): (row: ApprovalRow) => Approval | null {
  const recordOf = recordViewer(ctx, me)
  return (row) => approvalView(ctx, row, me, row.status === "pending" ? null : recordOf(row))
}

function usernames(ctx: Ctx, ids: (string | null | undefined)[]): Record<string, string> {
  const rows = ctx.db.all<{ id: string; username: string }>("SELECT id, username FROM users WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids))
  return Object.fromEntries(rows.map((u) => [u.id, u.username]))
}

export function approvalView(ctx: Ctx, row: ApprovalRow, me: UserRow, record: ApprovalRecord | null = null): Approval | null {
  const session = getSession(ctx, row.session_id)
  const w = session && getWorkspace(ctx, session.workspace_id)
  if (!session || !w) return null
  return {
    id: row.id,
    kind: row.kind,
    sessionId: row.session_id,
    workspaceId: w.id,
    requestedBy: row.requested_by_user_id,
    payload: payloadOf(ctx, row),
    status: row.status,
    decidedBy: row.decided_by_user_id,
    reason: row.reason,
    created: row.created,
    decidedAt: row.decided_at,
    canDecide: row.status === "pending" && eligibleApprovers(ctx, w, session).includes(me.id),
    canApprove: row.status === "pending" && (row.kind in ADMIN_APPROVES ? isWorkspaceAdmin(ctx, me.id, w) : eligibleApprovers(ctx, w, session).includes(me.id)),
    usernames: usernames(ctx, [row.requested_by_user_id, row.decided_by_user_id, record?.cancelled?.userId]),
    record,
  }
}

function accessLabel(ctx: Ctx, kind: SessionAccess["kind"], ref: string): string {
  if (kind === "rollback")
    return ref === "privileged"
      ? "Earlier Execution work with credentials, connectors or internal network access"
      : "The agent's reason for going back to Plan mode"
  const table = SOURCE_TABLES[kind]
  if (!table) return ref
  if (kind === "data_source" && ctx.db.get("SELECT 1 FROM data_sources WHERE id = ? AND kind = 'workspace_logs'", ref)) return "Past sessions"
  const row = ctx.db.get<{ name: string }>(`SELECT ${kind === "upload" ? "filename" : "name"} AS name FROM ${table} WHERE id = ?`, ref)
  return row?.name ?? "(removed)"
}

function sessionAccesses(ctx: Ctx, id: string): SessionAccess[] {
  type AccessRow = {
    source_kind: SessionAccess["kind"]
    source_ref: string
    confidentiality: SessionAccess["confidentiality"]
    integrity: SessionAccess["integrity"]
    pi_flagged: number
    first_seen: string
  }
  return ctx.db.all<AccessRow>("SELECT * FROM session_accesses WHERE session_id = ? ORDER BY first_seen, rowid", id).map((a) => ({
    kind: a.source_kind,
    ref: a.source_ref,
    label: accessLabel(ctx, a.source_kind, a.source_ref),
    confidentiality: a.confidentiality,
    integrity: a.integrity,
    piFlagged: !!a.pi_flagged,
    firstSeen: a.first_seen,
  }))
}

export function sourcesRead(ctx: Ctx, session: SessionRow) {
  const w = getWorkspace(ctx, session.workspace_id)!
  const accesses = hideNames(sessionAccesses(ctx, session.id), (kind, id) => everyMemberMaySee(ctx, w, kind, id))
  return readSources(accesses, !!session.workspace_read, sessionContext(ctx, session.id))
}

export function sessionDetail(ctx: Ctx, actor: UserRow, id: string, after: number): SessionDetail {
  const row = getSession(ctx, id)
  if (!row) throw notFound("Session")
  accessibleWorkspace(ctx, actor, row.workspace_id)
  type EventRow = { seq: number; mode: Session["mode"]; kind: EventKind; payload: string; tokens_in: number; tokens_out: number; usd: number; created: string }
  const page = ctx.db.all<EventRow & { bytes: number }>(
    `SELECT * FROM (SELECT *, sum(length(payload)) OVER (ORDER BY seq) AS bytes FROM session_events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?)
     WHERE bytes - length(payload) < ?`,
    id,
    Number.isFinite(after) ? after : 0,
    MAX_EVENTS,
    MAX_EVENT_BYTES,
  )
  const last = page.at(-1)?.seq ?? 0
  return {
    session: sessionView(ctx, row),
    hasMore: !!ctx.db.get("SELECT 1 FROM session_events WHERE session_id = ? AND seq > ? LIMIT 1", id, Math.max(last, Number.isFinite(after) ? after : 0)),
    events: page.map((e) => ({
      seq: e.seq,
      mode: e.mode,
      kind: e.kind,
      payload: json<EventPayload>(e.payload),
      tokensIn: e.tokens_in,
      tokensOut: e.tokens_out,
      usd: e.usd,
      created: e.created,
    })),
    accesses: sessionAccesses(ctx, id),
    approvals: ctx.db
      .all<ApprovalRow>("SELECT * FROM approvals WHERE session_id = ? ORDER BY created", id)
      .map(approvalViewer(ctx, actor))
      .filter((a) => a !== null),
    pendingMessages: ctx.db
      .all<PendingMessageRow>("SELECT * FROM pending_messages WHERE session_id = ? AND (returned = 0 OR user_id = ?) ORDER BY rowid", id, actor.id)
      .map((m) => ({ id: m.id, userId: m.user_id, text: m.text, attachmentIds: json<string[]>(m.attachment_ids), created: m.created, returned: !!m.returned })),
    subagentRuns: runsOf(ctx, id),
    context: sessionContext(ctx, id),
  }
}

function sessionContext(ctx: Ctx, id: string): SessionContext {
  const start = phaseStart(ctx, id)
  const later = ctx.db.all<{ payload: string }>(
    "SELECT payload FROM session_events WHERE session_id = ? AND seq > ? AND (kind = 'skill_invocation' OR json_extract(payload, '$.injectedInstructions') IS NOT NULL) ORDER BY seq",
    id,
    start,
  )
  const invoked: SessionContext["invoked"] = []
  const attached = new Set<string>()
  for (const row of later) {
    const payload = json<EventPayload>(row.payload)
    if (payload.skill) invoked.push({ source: payload.skill.source, handle: payload.skill.handle, ...(payload.skill.path ? { path: payload.skill.path } : {}) })
    for (const file of payload.injectedInstructions ?? []) attached.add(file.path)
  }
  return {
    snapshot: currentSnapshot(ctx, id)?.snapshot ?? null,
    invoked,
    attached: [...attached],
    toolReads: !!ctx.db.get(
      "SELECT 1 FROM session_events WHERE session_id = ? AND kind = 'tool_call' AND mode = 'plan' AND json_extract(payload, '$.name') IN ('Read', 'LS', 'Glob', 'Grep', 'Bash') LIMIT 1",
      id,
    ),
  }
}
