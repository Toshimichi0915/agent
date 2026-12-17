import * as React from "react"

import { errorText, toolSummary } from "@shared/wording"
import { api, type Failure } from "./api"
import { plural, resetTime, truncate } from "./format"
import { isSysAdmin, isWorkspaceAdmin } from "./perms"
import { useStore } from "./store"
import type { Approval, ApprovalKind, ID, Session, SessionAccess, SessionDetail, SessionStatus, Snapshot, SubagentEvent, Workspace } from "./types"

const STATUS_LABEL: Record<SessionStatus, string> = {
  queued: "Queued",
  running: "Working",
  awaiting_approval: "Needs approval",
  classifier_halted: "Paused for safety",
  waiting: "Waiting for you",
  done: "Closed",
  failed: "Failed",
  aborted: "Aborted",
}

const APPROVAL_TITLE: Record<ApprovalKind, string> = {
  plan_to_execution: "Review plan",
  add_credential: "Credential request",
  add_mcp_server: "Connector request",
  rollback_to_plan: "Request to return to Plan mode",
  schedule_register: "Schedule request",
  web_site_register: "Request to host a web app",
  service_register: "Request to add a service",
  classifier_override: "Paused by a safety check",
}

export const approvalTitle = (a: Pick<Approval, "kind" | "payload">) => (a.payload.schedule?.scheduleId ? "Schedule change request" : APPROVAL_TITLE[a.kind])

export function approvalSummary(a: Approval, db: Pick<Snapshot, "credentials" | "mcpServers">): string {
  const p = a.payload
  if (a.kind === "add_credential") return db.credentials.find((c) => c.id === p.credentialId)?.name ?? ""
  if (a.kind === "add_mcp_server") return db.mcpServers.find((m) => m.id === p.mcpServerId)?.name ?? ""
  const asked = (p.credentialIds?.length ?? 0) + (p.mcpServerIds?.length ?? 0)
  if (a.kind === "plan_to_execution")
    return asked ? `${plural(asked, "credential or connector", "credentials or connectors")} requested` : "No access requested"
  if (a.kind === "schedule_register") return p.schedule?.name ?? ""
  if (a.kind === "web_site_register") return p.site?.name ?? ""
  if (a.kind === "service_register") return p.service ? `${p.service.name} (${p.service.image})` : ""
  if (a.kind === "classifier_override") return truncate(triedText(p.toolName ?? "", p.args), 120)
  return ""
}

export { errorText, toolSummary }

export type Block = { kind: "setup" | "paused" | "server_limit" | "workspace_limit"; text: string; fix?: { to: string; label: string } }

export function startBlocked(db: Snapshot, w?: Workspace): Block | null {
  const sys = isSysAdmin(db.me)
  const server = sys ? "/settings/admin/spending" : null
  if (w?.configInvalid) return { kind: "setup", text: "This workspace needs setup before the agent can work in it." }
  if (db.serverBlock === "paused")
    return { kind: "paused", text: "hortus is paused by a System Admin.", fix: server ? { to: server, label: "Resume in Admin settings" } : undefined }
  if (db.serverBlock === "global_daily_usd")
    return {
      kind: "server_limit",
      text: `Today's spending limit for this server has been reached. It resets at ${resetTime()}, or a System Admin can raise it.`,
      fix: server ? { to: server, label: "Raise the limit in Admin settings" } : undefined,
    }
  if (!w || w.spentTodayUsd < w.dailyUsd) return null
  const capped = w.dailyUsd >= w.maxDailyUsd
  return {
    kind: "workspace_limit",
    text: `Today's spending limit for this workspace has been reached. It resets at ${resetTime()}, or ${capped ? "a System Admin can raise this workspace's ceiling" : "a Workspace Admin can raise it"}.`,
    fix: sys || (!capped && isWorkspaceAdmin(db, db.me, w)) ? { to: `/settings/workspace/${w.id}/budgets`, label: "Open Budgets & limits" } : undefined,
  }
}

export function actionText(name: string, args: unknown): string {
  const command = (args as { command?: unknown } | null | undefined)?.command
  return name === "Bash" && typeof command === "string" && command ? command : JSON.stringify(args ?? {}, null, 2)
}

export function triedText(name: string, args: unknown): string {
  const { verb, target } = toolSummary(name, args, "tried")
  return target ? `${verb} ${target}` : verb
}

export const wasRead = (a: SessionAccess) => a.kind !== "rollback" || a.ref !== "privileged"

export const SOURCE_LABEL: Record<Exclude<SessionAccess["kind"], "rollback">, string> = {
  data_source: "data source",
  web: "web page",
  web_logs: "web app logs",
  service_logs: "service logs",
  upload: "uploaded file",
  trigger_channel: "chat channel",
  mcp: "connector",
  browser: "website",
  schedule_check: "schedule check result",
  schedule_logs: "schedule check log",
}

export const statusLabel = (s: Pick<Session, "status" | "isScheduled">) => (s.status === "done" && s.isScheduled ? "Finished" : STATUS_LABEL[s.status])

export const workingInBackground = (s: Pick<Session, "status" | "activeSubagents">) => (s.status === "waiting" ? s.activeSubagents : 0)

export const liveStatusLabel = (s: Pick<Session, "status" | "isScheduled" | "activeSubagents">) => {
  const n = workingInBackground(s)
  return n ? `${statusLabel(s)} · ${plural(n, "subagent")} working` : statusLabel(s)
}
export const isTerminal = (s: Pick<Session, "status">) => s.status === "done" || s.status === "failed" || s.status === "aborted"

export function endedText(s: Session): string {
  const what = s.isScheduled ? "This scheduled run" : "This session"
  if (s.status === "done") return s.isScheduled ? "This scheduled run finished." : "This session is closed."
  if (s.status === "failed") return `${what} failed${s.error ? ` because ${errorText(s.error)}` : ""}.`
  return s.error ? `${what} was stopped because ${errorText(s.error)}.` : `${what} was aborted by a person.`
}

export const budgetUsedUp = (s: Session) => s.status === "waiting" && s.usageUsd >= s.budgetUsd

export const queueText = (s: Session) =>
  s.queueReason ? "Queued: every sandbox is busy. This starts by itself as soon as another session finishes." : "Starting…"

export type Detail = Omit<SessionDetail, "hasMore"> & { loaded: boolean }

export function useSubagentEvents(sessionId: ID, runId: ID | null, live: boolean): { events: SubagentEvent[]; failure?: Failure } {
  const snapshot = useStore((s) => s.snapshot)
  const refresh = live ? snapshot : null
  const [state, setState] = React.useState<{ runId: ID; events: SubagentEvent[]; failure?: Failure } | null>(null)
  React.useEffect(() => {
    if (!runId) return
    let live = true
    void api<{ events: SubagentEvent[] }>("GET", `/api/sessions/${sessionId}/subagents/${runId}`).then((r) => {
      if (live) setState((prev) => (r.ok ? { runId, events: r.value.events } : { runId, events: prev?.runId === runId ? prev.events : [], failure: r }))
    })
    return () => void (live = false)
  }, [sessionId, runId, live, refresh])
  return state && state.runId === runId ? state : { events: [] }
}
type Loader = { id: ID; detail: Detail | null; busy: boolean; again: boolean }

export function useSessionDetail(id: ID | undefined): { detail: Detail | undefined; failure: Failure | undefined } {
  const snapshot = useStore((s) => s.snapshot)
  const [state, setState] = React.useState<{ id: ID; detail?: Detail; failure?: Failure } | null>(null)
  const loader = React.useRef<Loader | null>(null)
  React.useEffect(() => {
    if (!id) return
    if (loader.current?.id !== id) loader.current = { id, detail: null, busy: false, again: false }
    const own = loader.current
    if (own.busy) return void (own.again = true)
    own.busy = true
    void (async () => {
      for (let more = true; more && loader.current === own;) {
        const r = await api<SessionDetail>("GET", `/api/sessions/${id}?after=${own.detail?.events.at(-1)?.seq ?? 0}`)
        if (loader.current !== own) return
        if (r.ok) {
          const { session, accesses, approvals, pendingMessages, context, subagentRuns, events } = r.value
          own.detail = {
            session,
            accesses,
            approvals,
            pendingMessages,
            context,
            subagentRuns,
            events: [...(own.detail?.events ?? []), ...events],
            loaded: own.detail?.loaded || !r.value.hasMore,
          }
        }
        setState({ id, detail: own.detail ?? undefined, failure: r.ok ? undefined : r })
        more = r.ok ? r.value.hasMore || own.again : false
        own.again = false
      }
      own.busy = false
    })()
  }, [id, snapshot])
  React.useEffect(() => () => void (loader.current = null), [])
  return state && state.id === id ? { detail: state.detail, failure: state.failure } : { detail: undefined, failure: undefined }
}
