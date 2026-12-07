import { cn } from "cn"
import {
  ArrowDownIcon,
  BanIcon,
  CalendarClockIcon,
  CircleCheckIcon,
  CoinsIcon,
  HistoryIcon,
  InfoIcon,
  KeyRoundIcon,
  MessageSquareOffIcon,
  PencilIcon,
  PlayIcon,
  ScissorsIcon,
  SquarePenIcon,
  TimerIcon,
  TriangleAlertIcon,
  Undo2Icon,
} from "lucide-react"
import * as React from "react"
import { Link, Navigate, useParams } from "react-router"

import { MAX_TIME_LIMIT_MIN } from "@shared/model"
import { SourcesRead } from "@/components/chat/approval-card"
import { Composer, ComposerNote, type ComposerHandle } from "@/components/chat/composer"
import { Markdown } from "@/components/chat/markdown"
import { Transcript } from "@/components/chat/transcript"
import { DialogForm, FieldBlock, FormDialog } from "@/components/editors"
import { TopBar } from "@/components/layout/app-shell"
import {
  ACCESS_NOTE,
  BlockedNotice,
  confirmAbort,
  envClashes,
  ModeBadge,
  RenameSessionForm,
  ResourceChecklist,
  SafetyBadge,
  safetyText,
  ScheduledBadge,
  StatusBadge,
  useFollowUp,
} from "@/components/sessions"
import { Callout, EmptyState, Pill, RowButton, RowMenu, toastResult, UnavailableMenuItem } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useBusy } from "@/hooks/use-busy"
import {
  addSessionConnector,
  addSessionCredential,
  closeSession,
  compactSession,
  enterExecution,
  extendSession,
  interruptSession,
  markSessionNotificationsRead,
  rollbackSession,
  sendMessage,
  setSessionTimeLimit,
} from "@/lib/actions"
import type { Result } from "@/lib/api"
import { duration, fullTime, plural, truncate, usd } from "@/lib/format"
import { isMember, usableConnectors, usableCredentials, userName } from "@/lib/perms"
import { capHit, endedText, isTerminal, queueText, startBlocked, statusLabel, useSessionDetail, wasRead, type Detail } from "@/lib/sessions"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { ID, Session, Workspace } from "@/lib/types"
import { WorkspaceUnavailable } from "@/pages/workspace"

type DialogKind = "rename" | "execute" | "access" | "extend" | "time"

function EnterExecutionForm({ session, workspace, onDone }: { session: Session; workspace: Workspace; onDone: () => void }) {
  const db = useDb()
  const [text, setText] = React.useState("")
  const [credentialIds, setCredentialIds] = React.useState<ID[]>([])
  const [mcpServerIds, setMcpServerIds] = React.useState<ID[]>([])
  const credentials = usableCredentials(db, workspace)
  return (
    <DialogForm
      title="Start working without a plan"
      description="The agent switches to Execution mode now: it can change files and use the internet. This is offered because the session hasn't read anything private or untrusted. The agent keeps the conversation so far, but can no longer read your team's data sources."
      submitLabel="Switch to Execution"
      canSubmit={!envClashes(credentials.filter((c) => credentialIds.includes(c.id))).length}
      save={() => enterExecution(session.id, { text: text.trim(), credentialIds, mcpServerIds })}
      onSaved={() => {
        toast.success("Switched to Execution mode")
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock label="First instruction (optional)" htmlFor="exec-text" hint="Leave empty to switch modes and type your instruction afterwards.">
        <Textarea id="exec-text" value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="Go ahead and make the change we discussed." />
      </FieldBlock>
      <div>
        <p className="mb-0.5 text-sm font-medium">Access for this session</p>
        <p className="mb-2 text-xs text-muted-foreground">{ACCESS_NOTE}</p>
        <ResourceChecklist
          credentials={credentials}
          connectors={usableConnectors(db, workspace)}
          credentialIds={credentialIds}
          mcpServerIds={mcpServerIds}
          onChange={(c, m) => (setCredentialIds(c), setMcpServerIds(m))}
        />
      </div>
    </DialogForm>
  )
}

function AddAccessForm({ session, workspace, onDone }: { session: Session; workspace: Workspace; onDone: () => void }) {
  const db = useDb()
  const [credentialIds, setCredentialIds] = React.useState<ID[]>([])
  const [mcpServerIds, setMcpServerIds] = React.useState<ID[]>([])
  const mounted = db.credentials.filter((c) => session.approvedCredentialIds.includes(c.id))
  const credentials = usableCredentials(db, workspace).filter((c) => !session.approvedCredentialIds.includes(c.id))
  const connectors = usableConnectors(db, workspace).filter((m) => !session.approvedMcpServerIds.includes(m.id))
  const chosen = credentials.filter((c) => credentialIds.includes(c.id))
  const clashes = envClashes([...mounted, ...chosen])
  const save = async (): Promise<Result<unknown>> => {
    const added: ID[] = []
    const tasks = [...credentialIds.map((id) => [id, addSessionCredential] as const), ...mcpServerIds.map((id) => [id, addSessionConnector] as const)]
    for (const [id, add] of tasks) {
      const r = await add(session.id, id)
      if (r.ok) {
        added.push(id)
        continue
      }
      setCredentialIds(credentialIds.filter((x) => !added.includes(x)))
      setMcpServerIds(mcpServerIds.filter((x) => !added.includes(x)))
      return added.length ? { ...r, error: `Added ${added.length} of ${tasks.length} to the session, then this went wrong: ${r.error}` } : r
    }
    return { ok: true, value: null }
  }
  return (
    <DialogForm
      title="Add a credential or connector"
      description="The session can use what you add from its next step on. From then on its risky actions get an automatic safety check before they run."
      submitLabel="Add to session"
      canSubmit={credentialIds.length + mcpServerIds.length > 0 && !clashes.length}
      save={save}
      onSaved={() => {
        toast.success("Added to the session")
        onDone()
      }}
      onCancel={onDone}
    >
      <ResourceChecklist
        credentials={credentials}
        connectors={connectors}
        credentialIds={credentialIds}
        mcpServerIds={mcpServerIds}
        onChange={(c, m) => (setCredentialIds(c), setMcpServerIds(m))}
        empty={
          usableCredentials(db, workspace).length + usableConnectors(db, workspace).length
            ? "Everything that is turned on for this workspace is already available to this session."
            : undefined
        }
      />
      {clashes.some((clash) => clash.names.some((name) => mounted.some((c) => c.name === name))) && (
        <Callout tone="rose" title="Already set in this session">
          {clashes.map((clash) => `${clash.key} (${clash.names.join(", ")})`).join("; ")}. A credential that sets the same variable as one already in use can't
          be added.
        </Callout>
      )}
    </DialogForm>
  )
}

function ExtendForm({ session, workspace, onDone }: { session: Session; workspace: Workspace; onDone: () => void }) {
  const db = useDb()
  const cap = capHit(session)
  const headroom = Math.max(0, workspace.dailyUsd - workspace.spentTodayUsd)
  const [budget, setBudget] = React.useState(
    cap === "turns" ? "" : String(Math.min(workspace.defaultSessionUsd ?? db.limits.defaultSessionUsd, Math.floor(headroom * 100) / 100)),
  )
  const [turns, setTurns] = React.useState(cap === "budget" ? "" : String(workspace.defaultMaxTurns ?? db.limits.defaultMaxTurns))
  const budgetUsd = Number(budget) || 0
  const extraTurns = Math.floor(Number(turns)) || 0
  return (
    <DialogForm
      title="Add budget or turns"
      description={`This session has used ${usd(session.usageUsd)} of ${usd(session.budgetUsd)} and ${session.turns} of ${plural(session.maxTurns, "turn")}. A turn is one reply from the model.`}
      submitLabel="Add"
      canSubmit={budgetUsd > 0 || extraTurns > 0}
      save={() => extendSession(session.id, { budgetUsd: budgetUsd > 0 ? budgetUsd : undefined, turns: extraTurns > 0 ? extraTurns : undefined })}
      onSaved={() => {
        toast.success("Limits raised. Send a message to continue.")
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock
        label="Budget to add (USD)"
        htmlFor="extend-budget"
        hint={`This workspace has ${usd(headroom)} left of today's ${usd(workspace.dailyUsd)} spending limit.`}
      >
        <Input id="extend-budget" type="number" inputMode="decimal" min="0" step="0.01" value={budget} onChange={(e) => setBudget(e.target.value)} />
      </FieldBlock>
      <FieldBlock label="Turns to add" htmlFor="extend-turns">
        <Input id="extend-turns" type="number" inputMode="numeric" min="0" step="1" value={turns} onChange={(e) => setTurns(e.target.value)} />
      </FieldBlock>
    </DialogForm>
  )
}

function TimeLimitForm({ session, workspace, onDone }: { session: Session; workspace: Workspace; onDone: () => void }) {
  const db = useDb()
  const plan = workspace.defaultPlanTimeLimitMin ?? db.limits.defaultPlanTimeLimitMin
  const execution = workspace.defaultExecutionTimeLimitMin ?? db.limits.defaultExecutionTimeLimitMin
  const [minutes, setMinutes] = React.useState(session.ownTimeLimitMin == null ? "" : String(session.ownTimeLimitMin))
  const value = minutes.trim() === "" ? null : Number(minutes)
  const valid = value === null || (Number.isInteger(value) && value >= 1 && value <= MAX_TIME_LIMIT_MIN)
  return (
    <DialogForm
      title="Change time limit"
      description="How long the agent may keep working each time it starts, after a message or an approval, before it stops and waits for you. The new limit also applies to work already in progress."
      submitLabel="Save"
      canSubmit={valid}
      save={() => setSessionTimeLimit(session.id, value)}
      onSaved={() => {
        toast.success(value === null ? "This session now uses the workspace's time limit." : `Time limit set to ${duration(value)}.`)
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock
        label="Minutes each time the agent works"
        htmlFor="time-limit"
        hint={`From 1 to ${MAX_TIME_LIMIT_MIN} (24 hours), in both Plan and Execution mode. Leave empty to use the workspace's limits: ${duration(plan)} in Plan mode, ${duration(execution)} in Execution mode.`}
      >
        <Input
          id="time-limit"
          type="number"
          inputMode="numeric"
          min="1"
          max={MAX_TIME_LIMIT_MIN}
          step="1"
          placeholder={String(session.mode === "plan" ? plan : execution)}
          value={minutes}
          aria-invalid={!valid}
          onChange={(e) => setMinutes(e.target.value)}
        />
      </FieldBlock>
    </DialogForm>
  )
}

function useNow(ticking: boolean): number {
  const [now, setNow] = React.useState(Date.now)
  React.useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(timer)
  }, [ticking])
  return now
}

function TimeUsage({ s }: { s: Session }) {
  const now = useNow(!!s.runStarted)
  const thisRun = s.runStarted ? Math.max(0, now - Date.parse(s.runStarted)) / 1000 : 0
  const usedMin = Math.floor((thisRun + (s.isScheduled ? s.activeRuntimeS : 0)) / 60)
  const limit = duration(s.timeLimitMin)
  if (s.isScheduled) return <Meter label="Time" used={usedMin} max={s.timeLimitMin} text={`${duration(usedMin)} of ${limit}`} />
  if (s.runStarted) return <Meter label="Time used since the agent started" used={usedMin} max={s.timeLimitMin} text={`${duration(usedMin)} of ${limit}`} />
  return (
    <div className="flex justify-between gap-2 text-sm">
      <span>Time limit</span>
      <span className="text-muted-foreground">
        {limit} each time{s.ownTimeLimitMin == null ? "" : " (set for this session)"}
      </span>
    </div>
  )
}

function Meter({ label, used, max, text }: { label: string; used: number; max: number; text: string }) {
  const ratio = max > 0 ? Math.min(1, used / max) : 0
  return (
    <div>
      <div className="mb-1 flex justify-between gap-2 text-sm">
        <span>{label}</span>
        <span className="text-muted-foreground tabular-nums">{text}</span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ratio * 100)}
        aria-valuetext={text}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn("h-full rounded-full", ratio >= 1 ? "bg-rose-600" : ratio >= 0.8 ? "bg-amber-500" : "bg-brand")}
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
    </div>
  )
}

function DetailsBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2 border-t px-4 py-4 first:border-t-0">
      <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{title}</h3>
      {children}
    </section>
  )
}

function SessionDetails({ detail, workspace }: { detail: Detail; workspace: Workspace }) {
  const db = useDb()
  const s = detail.session
  const schedule = db.schedules.find((x) => x.id === s.scheduleId)
  const mounted = [
    ...db.credentials.filter((c) => s.approvedCredentialIds.includes(c.id)),
    ...db.mcpServers.filter((m) => s.approvedMcpServerIds.includes(m.id)),
  ]
  const hiddenAccess = s.approvedCredentialIds.length + s.approvedMcpServerIds.length - mounted.length
  return (
    <div
      tabIndex={0}
      role="region"
      aria-label="Session details"
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <DetailsBlock title="Session">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-muted-foreground">Workspace</dt>
          <dd>{workspace.name}</dd>
          <dt className="text-muted-foreground">Started by</dt>
          <dd>{s.isScheduled ? `Schedule${schedule ? ` “${schedule.name}”` : ""}` : s.initiatorUserId ? userName(db, s.initiatorUserId) : "A chat message"}</dd>
          {!s.isScheduled && s.currentActorUserId && s.currentActorUserId !== s.initiatorUserId && (
            <>
              <dt className="text-muted-foreground">Now driven by</dt>
              <dd>{userName(db, s.currentActorUserId)}</dd>
            </>
          )}
          <dt className="text-muted-foreground">Started</dt>
          <dd>{fullTime(s.created)}</dd>
          {s.closed && (
            <>
              <dt className="text-muted-foreground">Ended</dt>
              <dd>{fullTime(s.closed)}</dd>
            </>
          )}
        </dl>
      </DetailsBlock>
      <DetailsBlock title="Usage and limits">
        <Meter label="Budget" used={s.usageUsd} max={s.budgetUsd} text={`${usd(s.usageUsd)} of ${usd(s.budgetUsd)}`} />
        <Meter label="Turns" used={s.turns} max={s.maxTurns} text={`${s.turns} of ${s.maxTurns}`} />
        <TimeUsage s={s} />
        <p className="text-xs text-muted-foreground">
          {s.isScheduled
            ? "A scheduled run ends as failed when any limit is reached. Its limits can't be raised."
            : "The agent stops and waits for you when any limit is reached. You can then add budget or turns. The time limit starts again each time the agent starts working, after a message or an approval."}
        </p>
      </DetailsBlock>
      <DetailsBlock title="Safety checks">
        <p className="text-sm">{safetyText(s)}</p>
      </DetailsBlock>
      <DetailsBlock title="Access">
        {mounted.length + hiddenAccess === 0 ? (
          <p className="text-sm text-muted-foreground">No credentials or connectors.</p>
        ) : (
          <ul className="space-y-1 text-sm">
            {mounted.map((r) => (
              <li key={r.id} className="font-mono text-[0.8125rem]">
                {r.name}
              </li>
            ))}
            {hiddenAccess > 0 && <li className="text-muted-foreground">{plural(hiddenAccess, "item")} you don't have access to see</li>}
          </ul>
        )}
      </DetailsBlock>
      <DetailsBlock title="Private or untrusted content read">
        <SourcesRead accesses={detail.accesses} workspaceRead={s.workspaceRead} empty="Nothing so far." />
      </DetailsBlock>
      {s.schedulePrompt && (
        <DetailsBlock title="What this run was told to do">
          <p className="text-sm whitespace-pre-wrap">{s.schedulePrompt}</p>
        </DetailsBlock>
      )}
      {s.approvedPlanMd && (
        <DetailsBlock title="Approved plan">
          <Markdown headingBase={3}>{s.approvedPlanMd}</Markdown>
        </DetailsBlock>
      )}
    </div>
  )
}

function WaitingItem({ ready, why, onSelect, children }: { ready: boolean; why: string; onSelect: () => void; children: React.ReactNode }) {
  return ready ? <DropdownMenuItem onSelect={onSelect}>{children}</DropdownMenuItem> : <UnavailableMenuItem why={why}>{children}</UnavailableMenuItem>
}

function EndBar({ icon, children, action }: { icon: React.ReactNode; children: React.ReactNode; action: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-2xl border bg-muted/30 px-4 py-3 text-sm">
      {icon}
      <p className="min-w-0 flex-1">{children}</p>
      {action}
    </div>
  )
}

const SAFETY_CHANGED: Record<Session["safety"], string> = {
  on: "Safety checks are now on.",
  off: "Safety checks are now off.",
  web_restricted: "Web access is now restricted until a person replies.",
}

function useAnnouncements(detail: Detail | undefined): string {
  const [message, setMessage] = React.useState("")
  const seen = React.useRef<{ id: ID; seq: number; status: string; safety: Session["safety"] } | null>(null)
  React.useEffect(() => {
    if (!detail?.loaded) return
    const { session, events } = detail
    const previous = seen.current
    seen.current = { id: session.id, seq: events.at(-1)?.seq ?? 0, status: session.status, safety: session.safety }
    if (previous?.id !== session.id) return
    const reply = events.findLast((e) => e.seq > previous.seq && e.kind === "assistant_msg" && e.payload.text?.trim())
    const parts = [
      reply ? `hortus replied: ${truncate((reply.payload.text ?? "").replace(/[*_`#>|]+/g, ""), 300)}` : "",
      previous.status !== session.status ? `Session status: ${statusLabel(session)}.` : "",
      previous.safety === session.safety
        ? ""
        : previous.safety === "web_restricted" && session.safety === "off"
          ? "Web access is no longer restricted."
          : SAFETY_CHANGED[session.safety],
    ].filter(Boolean)
    if (parts.length) setMessage(parts.join(" "))
  }, [detail])
  return message
}

function SessionView({ detail, workspace: w }: { detail: Detail; workspace: Workspace }) {
  const db = useDb()
  const s = detail.session
  const followUp = useFollowUp()
  const [dialog, setDialog] = React.useState<DialogKind | null>(null)
  const [detailsOpen, setDetailsOpen] = React.useState(false)
  const [busy, run] = useBusy()
  const scroller = React.useRef<HTMLDivElement>(null)
  const composer = React.useRef<ComposerHandle>(null)
  const pinned = React.useRef(true)
  const [away, setAway] = React.useState(false)
  const announcement = useAnnouncements(detail)

  const unread = db.notifications.some((n) => n.sessionId === s.id && !n.read)
  React.useEffect(() => {
    const mark = () => {
      if (unread && document.visibilityState === "visible") void markSessionNotificationsRead(s.id)
    }
    mark()
    document.addEventListener("visibilitychange", mark)
    return () => document.removeEventListener("visibilitychange", mark)
  }, [unread, s.id])

  const pendingId = detail.approvals.find((a) => a.status === "pending")?.id
  const topped = React.useRef<ID | undefined>(undefined)
  React.useLayoutEffect(() => {
    const el = scroller.current
    const fresh = topped.current !== pendingId
    topped.current = pendingId
    const active = document.activeElement
    if (fresh && (!active || active === document.body || active.id === "main" || active.matches(":disabled")))
      el?.querySelector<HTMLElement>("[data-pending-approval]")?.focus({ preventScroll: true })
    if (!el || !pinned.current) return
    el.scrollTop = el.scrollHeight
    const above = fresh ? (el.querySelector("[data-pending-approval]")?.getBoundingClientRect().top ?? Infinity) - el.getBoundingClientRect().top - 16 : 0
    if (above >= 0) return
    el.scrollTop += above
    pinned.current = false
  }, [detail, pendingId])

  const ended = isTerminal(s)
  const wasEnded = React.useRef(ended)
  React.useLayoutEffect(() => {
    if (ended && !wasEnded.current && document.activeElement === document.body) scroller.current?.focus()
    wasEnded.current = ended
  }, [ended])

  const [summarizing, setSummarizing] = React.useState(false)
  const waiting = s.status === "waiting" && !s.isScheduled && !summarizing
  const working = s.status === "running" || s.status === "queued"
  const cap = capHit(s)
  const blocked = startBlocked(db, w)
  const tainted = detail.accesses.some((a) => a.integrity === "TAINTED")
  const confidential = detail.accesses.some((a) => wasRead(a) && a.confidentiality === "PRIVATE")
  const earlierAccess = s.mode === "plan" && detail.accesses.some((a) => !wasRead(a))
  const notWaiting = summarizing
    ? "Available once the earlier conversation has been summarized."
    : s.isScheduled
      ? "Not available for scheduled runs: they work on their own."
      : isTerminal(s)
        ? "This session has ended."
        : "Available when the agent is waiting for you."
  const act = (task: () => Promise<Result<unknown>>, done: string) => run(async () => void toastResult(await task(), done))
  const summarize = async () => {
    setSummarizing(true)
    toastResult(await compactSession(s.id), "Earlier conversation summarized")
    setSummarizing(false)
  }
  const stop = () => act(() => interruptSession(s.id), "Stopped")
  const rollback = async () => {
    const confirmed = await confirm({
      title: "Go back to Plan mode?",
      description:
        "The agent can only read and research again. Credentials and connectors are taken away from the session, and the agent forgets its work in Execution. Files it already changed are kept.",
      confirmText: "Back to Plan mode",
    })
    if (confirmed) await act(() => rollbackSession(s.id), "Back in Plan mode")
  }
  const close = async () => {
    const confirmed = await confirm({
      title: "Close this session?",
      description: "A closed session can still be read, but not continued. Files in the workspace are kept.",
      confirmText: "Close session",
    })
    if (confirmed) await act(() => closeSession(s.id), "Session closed")
  }
  const note = summarizing
    ? "You can reply again once the summary is ready."
    : s.status === "awaiting_approval"
      ? "The agent is waiting for a decision on the request above."
      : s.isScheduled
        ? "Scheduled runs work on their own, so you can't reply here."
        : s.status === "classifier_halted"
          ? "The session is paused until someone decides the safety check above."
          : s.status === "queued"
            ? queueText(s)
            : s.status === "running"
              ? "The agent is working. Stop it to send another message."
              : cap
                ? "Add budget or turns to continue."
                : s.mode === "plan"
                  ? "Plan mode: the agent reads and researches, then asks you to approve a plan."
                  : "Execution mode: the agent can change files and use the internet."

  return (
    <>
      <TopBar
        border
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={() => setDetailsOpen(true)}>
              <InfoIcon /> <span className="max-sm:sr-only">Details</span>
            </Button>
            <RowMenu label="Session actions">
              <DropdownMenuItem onSelect={() => setDialog("rename")}>
                <PencilIcon /> Rename
              </DropdownMenuItem>
              <WaitingItem ready={waiting} why={notWaiting} onSelect={() => void summarize()}>
                <ScissorsIcon /> Summarize earlier conversation
              </WaitingItem>
              <WaitingItem ready={waiting} why={notWaiting} onSelect={() => setDialog("extend")}>
                <CoinsIcon /> Add budget or turns
              </WaitingItem>
              {s.isScheduled || ended ? (
                <UnavailableMenuItem why={ended ? "This session has already ended." : "A scheduled run keeps the time limit of its schedule."}>
                  <TimerIcon /> Change time limit
                </UnavailableMenuItem>
              ) : (
                <DropdownMenuItem onSelect={() => setDialog("time")}>
                  <TimerIcon /> Change time limit
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <WaitingItem ready={waiting} why={notWaiting} onSelect={() => void close()}>
                <CircleCheckIcon /> Close session
              </WaitingItem>
              {isTerminal(s) ? (
                <UnavailableMenuItem why="This session has already ended.">
                  <BanIcon /> Abort session
                </UnavailableMenuItem>
              ) : (
                <DropdownMenuItem variant="destructive" onSelect={() => void confirmAbort(s)}>
                  <BanIcon /> {s.isScheduled ? "Abort run" : "Abort session"}
                </DropdownMenuItem>
              )}
            </RowMenu>
          </>
        }
      >
        <h1 className="truncate text-sm font-medium" title={s.title}>
          {s.title}
        </h1>
      </TopBar>
      <div className="flex flex-wrap items-center gap-1.5 border-b px-4 py-2 text-xs text-muted-foreground">
        <ModeBadge mode={s.mode} />
        <StatusBadge session={s} />
        {s.isScheduled && <ScheduledBadge />}
        <SafetyBadge session={s} />
        {tainted && (
          <Pill
            tone="amber"
            icon={<TriangleAlertIcon />}
            focusable
            title="The agent has read content written by people outside your team (web pages, uploads or chat messages), or a note it wrote itself while it could read such content. It treats that content as information only, and a person must approve a plan before it can act on it."
          >
            Untrusted content read
          </Pill>
        )}
        {confidential && (
          <Pill
            tone="violet"
            focusable
            title="The agent has read private data from your team's data sources. What it may do with the internet is restricted from here on."
          >
            Private data read
          </Pill>
        )}
        {earlierAccess && (
          <Pill
            tone="violet"
            icon={<HistoryIcon />}
            focusable
            title="Earlier Execution work in this session had credentials, connectors or internal network access. Web lookups stay checked, and going back to Execution needs an approved plan."
          >
            Used access earlier
          </Pill>
        )}
        <span className="ml-auto tabular-nums">
          {usd(s.usageUsd)} of {usd(s.budgetUsd)} · {s.turns} of {plural(s.maxTurns, "turn")}
        </span>
      </div>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <div
        ref={scroller}
        id="conversation"
        role="region"
        aria-label="Conversation"
        tabIndex={0}
        className="relative min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onScroll={(e) => {
          const el = e.currentTarget
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
          setAway(!pinned.current)
        }}
      >
        <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6">
          <Transcript session={s} events={detail.events} approvals={detail.approvals} accesses={detail.accesses} scrollerRef={scroller} />
        </div>
      </div>
      <div className="relative mx-auto w-full max-w-3xl shrink-0 space-y-2 px-4 pt-1 pb-3 sm:px-6">
        {away && (
          <Button
            variant="outline"
            size="icon"
            aria-label="Jump to the latest message"
            className="absolute -top-11 left-1/2 -translate-x-1/2 rounded-full shadow-sm"
            onClick={() => {
              pinned.current = true
              scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
              if (waiting || working) composer.current?.focus()
              else scroller.current?.focus()
            }}
          >
            <ArrowDownIcon />
          </Button>
        )}
        {isTerminal(s) ? (
          <EndBar
            icon={<MessageSquareOffIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
            action={
              s.isScheduled ? (
                <Button size="sm" disabled={busy} onClick={() => void run(() => followUp(s))}>
                  <SquarePenIcon /> Follow up
                </Button>
              ) : (
                <Button asChild size="sm" variant="outline">
                  <Link to={`/w/${w.id}/new`}>
                    <SquarePenIcon /> New session
                  </Link>
                </Button>
              )
            }
          >
            {endedText(s)}
            {s.isScheduled && (
              <span className="block text-xs text-muted-foreground">
                A follow-up starts a new Plan session that begins with a summary of this run. If you already have one open, the button takes you back to it.
              </span>
            )}
          </EndBar>
        ) : s.isScheduled ? (
          <EndBar
            icon={working ? <Spinner decorative className="size-4" /> : <CalendarClockIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
            action={
              s.status !== "awaiting_approval" && (
                <RowButton heir="conversation" size="sm" variant="outline" onClick={() => void confirmAbort(s)}>
                  <BanIcon /> Abort run
                </RowButton>
              )
            }
          >
            {s.status === "queued" ? queueText(s) : note}
          </EndBar>
        ) : (
          <>
            {cap && (
              <Callout
                tone="amber"
                title={cap === "budget" ? "This session used up its budget" : "This session reached its turn limit"}
                action={
                  <RowButton heir="conversation" size="sm" onClick={() => setDialog("extend")}>
                    <CoinsIcon /> Add budget or turns
                  </RowButton>
                }
              >
                The agent stopped and is waiting. Add more to let it continue.
              </Callout>
            )}
            {waiting && !cap && <BlockedNotice block={blocked} title="The agent can't continue right now" id="session-blocked" />}
            {waiting && !cap && (s.mode === "execution" || s.clean) && (
              <div className="flex flex-wrap gap-1.5">
                {s.mode === "plan" ? (
                  <RowButton
                    heir="conversation"
                    variant="outline"
                    size="sm"
                    className="rounded-full"
                    disabled={!!blocked}
                    aria-describedby={blocked ? "session-blocked" : undefined}
                    onClick={() => setDialog("execute")}
                  >
                    <PlayIcon /> Start working without a plan
                  </RowButton>
                ) : (
                  <>
                    <Button variant="outline" size="sm" className="rounded-full" onClick={() => setDialog("access")}>
                      <KeyRoundIcon /> Add credential or connector
                    </Button>
                    <RowButton heir="conversation" variant="outline" size="sm" className="rounded-full" disabled={busy} onClick={() => void rollback()}>
                      <Undo2Icon /> Back to Plan mode
                    </RowButton>
                  </>
                )}
              </div>
            )}
            {summarizing && (
              <p role="status" className="flex items-center gap-2 px-2 text-sm text-muted-foreground">
                <Spinner decorative className="size-3.5" /> Summarizing the earlier conversation…
              </p>
            )}
            <Composer
              ref={composer}
              workspace={w}
              draftKey={s.id}
              autoFocus
              disabled={!waiting && !working}
              running={working}
              onStop={() => void stop()}
              describedBy="composer-note"
              placeholder={waiting ? "Reply to hortus…" : working ? "The agent is working…" : summarizing ? "Summarizing…" : "Waiting for a decision…"}
              onSubmit={async (text, attachmentIds) => {
                pinned.current = true
                const r = await sendMessage(s.id, { text, attachmentIds })
                if (!r.ok) toast.error(r.error)
                return r.ok
              }}
            />
            <ComposerNote id="composer-note">{note}</ComposerNote>
          </>
        )}
      </div>
      <Sheet open={detailsOpen} onOpenChange={setDetailsOpen}>
        <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-md">
          <SheetHeader className="border-b">
            <SheetTitle>Session details</SheetTitle>
            <SheetDescription>Usage, access and what this session has read.</SheetDescription>
          </SheetHeader>
          <SessionDetails detail={detail} workspace={w} />
        </SheetContent>
      </Sheet>
      <FormDialog className="sm:max-w-lg" open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        {dialog === "rename" && <RenameSessionForm session={s} onDone={() => setDialog(null)} />}
        {dialog === "execute" && <EnterExecutionForm session={s} workspace={w} onDone={() => setDialog(null)} />}
        {dialog === "access" && <AddAccessForm session={s} workspace={w} onDone={() => setDialog(null)} />}
        {dialog === "extend" && <ExtendForm session={s} workspace={w} onDone={() => setDialog(null)} />}
        {dialog === "time" && <TimeLimitForm session={s} workspace={w} onDone={() => setDialog(null)} />}
      </FormDialog>
    </>
  )
}

export function SessionPage() {
  const db = useDb()
  const me = useMe()
  const { wid, sid } = useParams()
  const w = db.workspaces.find((x) => x.id === wid)
  const { detail, failure } = useSessionDetail(sid)
  if (detail && detail.session.workspaceId !== wid) return <Navigate to={`/w/${detail.session.workspaceId}/s/${detail.session.id}`} replace />
  if (!w || !isMember(db, me, w)) return <WorkspaceUnavailable workspace={w} />
  if (detail) return <SessionView key={detail.session.id} detail={detail} workspace={w} />
  return (
    <>
      <TopBar border>
        <h1 className="text-sm font-medium">Session</h1>
      </TopBar>
      <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8">
        {failure ? (
          <EmptyState
            icon={<MessageSquareOffIcon />}
            title={failure.code === "not_found" ? "Session not found" : "This session could not be loaded"}
            description={failure.code === "not_found" ? "It may have been deleted with its workspace, or the link is wrong." : failure.error}
            action={
              <Button asChild variant="outline" size="sm">
                <Link to={`/w/${w.id}/new`}>New session</Link>
              </Button>
            }
          />
        ) : (
          <p role="status" className="flex items-center justify-center gap-2 py-14 text-sm text-muted-foreground">
            <Spinner decorative className="size-4" /> Loading session…
          </p>
        )}
      </div>
    </>
  )
}
