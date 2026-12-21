import type { RequestSearchParams } from "../../shared/api.ts"
import type { Approval, PastRequest, PastRequestDetail, PastRequests, ScheduleSpec, ServiceSpec, WebSiteSpec } from "../../shared/model.ts"
import { serviceAddresses } from "../../shared/services.ts"
import {
  actionText,
  approvalTitle,
  REQUEST_OUTCOME_LABELS,
  requestCancelledText,
  requestOutcome,
  requestOutcomeText,
  requestSummary,
} from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { accessibleWorkspace, memberWorkspaces } from "../core/acl.ts"
import { getSession } from "../core/sessions.ts"
import { nfkcFold } from "../db/index.ts"
import type { ApprovalRow, SessionRow, UserRow } from "../db/rows.ts"
import { notFound } from "../errors.ts"
import { approvalViewer } from "./views.ts"

type Found = { approval: Approval; session: SessionRow; workspaceName: string }

const summaryOf = ({ approval: a, session, workspaceName }: Found): PastRequest => ({
  id: a.id,
  sessionId: session.id,
  sessionTitle: session.title,
  workspaceId: a.workspaceId,
  workspaceName,
  outcome: requestOutcome(a),
  title: approvalTitle(a),
  outcomeText: requestOutcomeText(a),
  summary: requestSummary(a),
  decidedBy: a.decidedBy && a.usernames[a.decidedBy]!,
  closedAt: a.decidedAt ?? a.created,
})

const searchable = (text: string) =>
  nfkcFold(text)
    .replace(/[*`]+/g, "")
    .replace(/https?:\/\/(\S+?)\/?(?=\s|$)/g, "$1")

const searchWords = (query: string) =>
  searchable(query)
    .split(/\s+/)
    .filter((word) => word && word !== "·")

const scheduleText = (s: ScheduleSpec | undefined) =>
  s && [s.name, s.prompt, s.checkCommand, s.checkCwd, s.checkConfig?.url, s.checkConfig?.path, s.checkConfig?.query].filter(Boolean).join("\n")

const siteText = (s: WebSiteSpec | undefined, domain: string | undefined) =>
  s && `${s.name} ${s.command} /workspace/${s.cwd} ${[s.subdomain, domain].filter(Boolean).join(".")}`

const serviceText = (s: ServiceSpec | undefined) =>
  s &&
  [
    `${s.name} (${s.image})`,
    ...serviceAddresses(s),
    s.entrypoint,
    s.command,
    s.healthcheck,
    ...s.env.map((e) => `${e.key}=${e.value}`),
    ...s.mounts.map((m) => `${m.newName} ${m.mountPath}`),
  ].join("\n")

function searchText({ approval: a, session, workspaceName }: Found): string {
  const { payload: p, record } = a
  const parts = [
    approvalTitle(a),
    requestOutcomeText(a),
    REQUEST_OUTCOME_LABELS[requestOutcome(a)],
    a.decidedBy && `by ${a.usernames[a.decidedBy]}`,
    a.requestedBy && a.usernames[a.requestedBy],
    requestSummary(a),
    requestCancelledText(a, !!session.is_scheduled),
    session.title,
    workspaceName,
    a.reason,
    p.reason,
    p.planMd,
    record?.edits.planMd,
    record?.edits.prompt,
    scheduleText(p.schedule),
    scheduleText(p.schedule?.target?.before),
    scheduleText(record?.schedule),
    siteText(p.site, record?.webDomain),
    siteText(p.site?.target?.before, record?.webDomain),
    siteText(record?.site, record?.webDomain),
    serviceText(p.service),
    serviceText(p.service?.target?.before),
    serviceText(record?.service),
    a.kind === "classifier_override" && actionText(p.toolName ?? "", p.args),
    ...(record?.items ?? []).map((item) => `${item.name} ${item.description} ${item.detail}`),
  ]
  return searchable(parts.filter(Boolean).join("\n"))
}

const OUTCOME_SQL: Record<NonNullable<RequestSearchParams["outcome"]>, string> = {
  approved: "a.status = 'approved'",
  changes_requested: "a.status = 'rejected' AND a.kind = 'plan_to_execution'",
  rejected: "a.status = 'rejected' AND a.kind != 'plan_to_execution'",
  cancelled: "a.status = 'voided'",
}

export function pastRequests(ctx: Ctx, actor: UserRow, params: RequestSearchParams): PastRequests {
  const workspaces = new Map(
    memberWorkspaces(ctx, actor.id)
      .filter((w) => !ctx.runtime.deletingWorkspaces.has(w.id))
      .map((w) => [w.id, w.name]),
  )
  const from = "FROM approvals a JOIN sessions s ON s.id = a.session_id WHERE a.status != 'pending' AND s.workspace_id IN (SELECT value FROM json_each(?))"
  const mine = JSON.stringify([...workspaces.keys()])
  const filters: [sql: string, value?: string][] = []
  if (params.outcome) filters.push([OUTCOME_SQL[params.outcome]])
  if (params.kind) filters.push(["a.kind = ?", params.kind])
  if (params.workspace_id) filters.push(["s.workspace_id = ?", params.workspace_id])
  if (params.decided_by) filters.push(["a.decided_by_user_id = ?", params.decided_by])
  const ids = ctx.db.all<{ id: string }>(
    `SELECT a.id ${from} ${filters.map(([sql]) => `AND ${sql}`).join(" ")} ORDER BY coalesce(a.decided_at, a.created) DESC, a.rowid DESC`,
    mine,
    ...filters.flatMap(([, value]) => value ?? []),
  )
  const view = approvalViewer(ctx, actor)
  const find = ({ id }: { id: string }): Found => {
    const approval = view(ctx.db.get<ApprovalRow>("SELECT * FROM approvals WHERE id = ?", id)!)!
    return { approval, session: getSession(ctx, approval.sessionId)!, workspaceName: workspaces.get(approval.workspaceId)! }
  }
  const words = searchWords(params.q)
  const matches = words.length
    ? ids.filter((id) => {
        const text = searchText(find(id))
        return words.every((word) => text.includes(word))
      })
    : ids
  return {
    requests: matches.slice(0, params.limit).map((id) => summaryOf(find(id))),
    matching: matches.length,
    total: ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n ${from}`, mine)!.n,
    deciders: ctx.db.all<{ id: string; username: string }>(
      `SELECT id, username FROM users WHERE id IN (SELECT a.decided_by_user_id ${from}) ORDER BY username`,
      mine,
    ),
  }
}

export function pastRequest(ctx: Ctx, actor: UserRow, id: string): PastRequestDetail {
  const row = ctx.db.get<ApprovalRow>("SELECT * FROM approvals WHERE id = ? AND status != 'pending'", id)
  const session = row && getSession(ctx, row.session_id)
  if (!session) throw notFound("Request")
  const w = accessibleWorkspace(ctx, actor, session.workspace_id)
  const approval = approvalViewer(ctx, actor)(row)
  if (!approval) throw notFound("Request")
  return { request: summaryOf({ approval, session, workspaceName: w.name }), approval, isScheduled: !!session.is_scheduled }
}
