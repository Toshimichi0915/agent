import { cn } from "cn"
import {
  ArrowDownIcon,
  BanIcon,
  CalendarClockIcon,
  CircleCheckIcon,
  CoinsIcon,
  FileTextIcon,
  FolderOpenIcon,
  HistoryIcon,
  InfoIcon,
  KeyRoundIcon,
  MessageSquareOffIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  ScissorsIcon,
  SparklesIcon,
  SquarePenIcon,
  TimerIcon,
  TriangleAlertIcon,
  Undo2Icon,
  UserIcon,
  XIcon,
} from "lucide-react"
import * as React from "react"
import { Link, Navigate, useParams, useSearchParams } from "react-router"

import { MAX_TIME_LIMIT_MIN } from "@shared/model"
import { workspacePath } from "@shared/skills"
import { loadedFromWorkspace, readSources, wasRead } from "@shared/sources"
import { approvalTitle, requestOutcome, requestOutcomeText, requestSummary } from "@shared/wording"
import { OutcomeIcon } from "@/components/chat/approval-card"
import { Composer, ComposerNote, PendingMessageList, type ComposerHandle } from "@/components/chat/composer"
import { Markdown } from "@/components/chat/markdown"
import { SourcesRead } from "@/components/chat/request-details"
import { useSlashSkills } from "@/components/chat/slash-skills"
import { BackgroundSubagentsBar, hasActiveForeground, progressText, SubagentList, SubagentProvider } from "@/components/chat/subagents"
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
import { Checkbox } from "@/components/ui/checkbox"
import { returnFocus } from "@/components/ui/dialog"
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
  deleteUpload,
  enterExecution,
  extendSession,
  interruptSession,
  markSessionNotificationsRead,
  rollbackSession,
  sendMessage,
  sendPendingNow,
  setSessionTimeLimit,
  takePendingMessage,
} from "@/lib/actions"
import type { Failure, Result } from "@/lib/api"
import { duration, fullTime, plural, relTime, resetTime, truncate, usd } from "@/lib/format"
import { isMember, isWorkspaceAdmin, usableConnectors, usableCredentials, userName } from "@/lib/perms"
import { budgetUsedUp, endedText, isTerminal, queueText, startBlocked, statusLabel, useSessionDetail, type Detail } from "@/lib/sessions"
import { instructionsUrl, relPath, workspaceFileUrl } from "@/lib/skills"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { Approval, ID, PendingMessage, Session, Workspace } from "@/lib/types"
import { WorkspaceUnavailable } from "@/pages/workspace"

type DialogKind = "rename" | "execute" | "access" | "budget" | "time"

function EnterExecutionForm({ session, workspace, onDone }: { session: Session; workspace: Workspace; onDone: () => void }) {
  const db = useDb()
  const [text, setText] = React.useState("")
  const [credentialIds, setCredentialIds] = React.useState<ID[]>([])
  const [mcpServerIds, setMcpServerIds] = React.useState<ID[]>([])
  const area = React.useRef<HTMLTextAreaElement>(null)
  const credentials = usableCredentials(db, workspace)
  const slash = useSlashSkills({ workspace, cwd: session.cwd, text, setText, area, placement: "inline" })
  return (
    <DialogForm
      title="Start working without a plan"
      description="The agent switches to Execution mode now: it can change files and use the internet. This is offered because the session hasn't read anything private or untrusted. The agent keeps the conversation so far, but can no longer read your team's data sources."
      submitLabel="Switch to Execution"
      canSubmit={!envClashes(credentials.filter((c) => credentialIds.includes(c.id))).length && !slash.blockingError}
      save={() => enterExecution(session.id, { text: text.trim(), credentialIds, mcpServerIds }, true)}
      onSaved={() => {
        toast.success("Switched to Execution mode")
        onDone()
      }}
      onCancel={onDone}
    >
      {session.activeSubagents > 0 && (
        <Callout tone="amber" title={`${plural(session.activeSubagents, "subagent is", "subagents are")} still working`}>
          Switching modes stops {session.activeSubagents === 1 ? "it" : "them"}, and results that haven&apos;t come back yet are lost.
        </Callout>
      )}
      <div className="relative">
        <FieldBlock
          label="First instruction (optional)"
          htmlFor="exec-text"
          hint="Leave empty to switch modes and type your instruction afterwards. Start with / to use a skill."
        >
          <Textarea
            {...slash.textareaProps}
            ref={area}
            id="exec-text"
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              slash.syncCaret()
            }}
            onKeyDown={(e) => void slash.onKeyDown(e)}
            rows={3}
            placeholder="Go ahead and make the change we discussed."
          />
        </FieldBlock>
        {slash.list}
        <div className="-mx-4">{slash.line}</div>
        {slash.sheet}
      </div>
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
  const save = async (): Promise<Result<unknown> | null> => {
    const added: ID[] = []
    const tasks = [...credentialIds.map((id) => [id, addSessionCredential] as const), ...mcpServerIds.map((id) => [id, addSessionConnector] as const)]
    let takeOver = false
    for (const [id, add] of tasks) {
      const r = await withTakeover((stop) => add(session.id, id, (takeOver ||= stop)), "add")
      if (!r) return null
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

const QUICK_AMOUNTS = [1, 5, 10, 25]

function addBlocker(s: Session, w: Workspace, admin: boolean): string | null {
  if (isTerminal(s)) return "This session has ended."
  if (s.isScheduled && !admin) return "Only a Workspace Admin can add budget to a scheduled run."
  const headroom = addableCents(w)
  const reset = `It resets at ${resetTime()}, or an admin can raise it.`
  if (!headroom) return `Today's spending limit is used up. ${reset}`
  if (headroom < minTopUpCents(s))
    return `Only ${usd(headroom / 100)} is left of today's spending limit, less than this session has spent over its budget. ${reset}`
  return null
}

function AddBudgetForm({
  session: s,
  workspace: w,
  stoppedByLimit,
  onDone,
}: {
  session: Session
  workspace: Workspace
  stoppedByLimit: boolean
  onDone: () => void
}) {
  const db = useDb()
  const me = useMe()
  const headroomCents = addableCents(w)
  const need = minTopUpCents(s)
  const blocker = addBlocker(s, w, isWorkspaceAdmin(db, me, w))
  const [budget, setBudget] = React.useState(() => (blocker ? "" : centsText(Math.min(headroomCents, Math.max(need, 500)))))
  const [offerContinue] = React.useState(stoppedByLimit && s.status === "waiting")
  const [continueNow, setContinueNow] = React.useState(true)
  const budgetUsd = Number(budget || 0)
  const cents = Math.round(budgetUsd * 100)
  const working = s.status === "running" || s.status === "queued"
  const continuing = offerContinue && continueNow && !blocker
  const fail = (error: string): Failure => ({ ok: false, error })
  const save = async (): Promise<Result<unknown>> => {
    if (!Number.isFinite(budgetUsd) || budgetUsd < 0) return fail("Enter a dollar amount, such as 5.")
    if (need && cents < need)
      return fail(`Add at least ${usd(need / 100)}. This session has already spent ${usd(s.usageUsd)}, more than its budget of ${usd(s.budgetUsd)}.`)
    if (cents <= 0) return fail("Enter an amount of at least $0.01.")
    if (cents > headroomCents) return fail(`At most ${usd(headroomCents / 100)} can be added today.`)
    return extendSession(s.id, cents / 100)
  }
  return (
    <DialogForm
      title="Add budget"
      description={
        working
          ? "The agent is working. It keeps going with the new budget, so there's no need to stop it."
          : offerContinue
            ? "The agent stopped when it ran out of budget. Add more to let it continue."
            : budgetUsedUp(s)
              ? "This session has used up its budget. Add more to send another message."
              : "Raise this session's budget before it runs out."
      }
      errorTitle="Could not add"
      submitLabel={continuing ? "Add and continue" : "Add"}
      canSubmit={!blocker}
      noValidate
      save={save}
      onSaved={async () => {
        onDone()
        if (continuing) {
          const sent = await sendMessage(s.id, { text: "Continue where you left off.", attachmentIds: [] })
          return sent.ok ? toast.success("Budget added. Continuing…") : toast.error(`Budget added, but the agent could not continue: ${sent.error}`)
        }
        toast.success(working ? "Budget added. The agent keeps working." : budgetUsedUp(s) ? "Budget added. Send a message to continue." : "Budget added.")
      }}
      onCancel={onDone}
    >
      <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm tabular-nums">
        Used {usd(s.usageUsd)} of {usd(s.budgetUsd)}
      </p>
      {blocker ? (
        <Callout tone="amber" title="No budget can be added now">
          {blocker}
        </Callout>
      ) : (
        <div className="space-y-2">
          <FieldBlock
            label="Budget to add (USD)"
            htmlFor="add-budget"
            hint={`New budget: ${usd((Math.round(s.budgetUsd * 100) + (Number.isFinite(cents) && cents > 0 ? cents : 0)) / 100)}. You can add up to ${usd(headroomCents / 100)} today: that's what is left of today's spending limits.`}
          >
            <Input id="add-budget" type="number" inputMode="decimal" min="0" step="0.01" value={budget} onChange={(e) => setBudget(e.target.value)} />
          </FieldBlock>
          {quickAmounts(headroomCents, need).length > 0 && (
            <div role="group" aria-label="Quick amounts" className="flex flex-wrap gap-1.5">
              {quickAmounts(headroomCents, need).map((v) => (
                <Button
                  key={v}
                  type="button"
                  size="sm"
                  variant={cents === v * 100 ? "secondary" : "outline"}
                  aria-pressed={cents === v * 100}
                  aria-label={`Add $${v}`}
                  className="rounded-full tabular-nums"
                  onClick={() => setBudget(centsText(v * 100))}
                >
                  +${v}
                </Button>
              ))}
            </div>
          )}
        </div>
      )}
      {offerContinue && !blocker && (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={continueNow} onCheckedChange={(v) => setContinueNow(v === true)} />
          Let the agent continue right away
        </label>
      )}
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

const centsText = (cents: number) => (cents / 100).toFixed(2)
const addableCents = (w: Workspace) => Math.round(w.budgetAddableTodayUsd * 100)
const minTopUpCents = (s: Session) => (s.usageUsd >= s.budgetUsd ? Math.floor((s.usageUsd - s.budgetUsd) * 100 + 1e-6) + 1 : 0)
const quickAmounts = (headroomCents: number, need: number) => QUICK_AMOUNTS.filter((v) => v * 100 <= headroomCents && v * 100 >= need)

function budgetLevel(s: Session): 0 | 80 | 95 | 100 {
  const pct = s.budgetUsd > 0 ? (s.usageUsd / s.budgetUsd) * 100 : 100
  return pct >= 100 ? 100 : pct >= 95 ? 95 : pct >= 80 ? 80 : 0
}

type Warning = { level: number; limit: number }

function nearLimit(s: Session, dismissed: Warning | null): Warning | null {
  if (isTerminal(s) || budgetUsedUp(s)) return null
  const level = budgetLevel(s)
  if (!level || (dismissed?.limit === s.budgetUsd && level <= dismissed.level)) return null
  return { level, limit: s.budgetUsd }
}

function NearLimitBanner({
  session: s,
  warning,
  blocked,
  onAdd,
  onDismiss,
}: {
  session: Session
  warning: Warning
  blocked: string | null
  onAdd: () => void
  onDismiss: () => void
}) {
  const out = warning.level >= 100
  const working = s.status === "running" || s.status === "queued" || s.status === "awaiting_approval" || s.status === "classifier_halted"
  const then = s.isScheduled
    ? out
      ? "The run stops at its next step and is marked as failed."
      : "The run stops and is marked as failed when it runs out."
    : out
      ? "The agent stops before its next step."
      : working
        ? "The agent stops when it runs out."
        : "Your next turn stops when it runs out."
  return (
    <div className="flex items-center gap-2 rounded-xl border border-amber-600/30 bg-amber-500/10 py-1.5 pr-1.5 pl-3 text-sm text-amber-900 dark:text-amber-200">
      <CoinsIcon className="size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        <span className="font-medium">{out ? "Budget used up" : "Budget almost used up"}:</span>{" "}
        <span className="tabular-nums">
          {usd(s.usageUsd)} of {usd(s.budgetUsd)} used.
        </span>{" "}
        {then}
        {blocked && ` ${blocked}`}
      </p>
      {!blocked && (
        <RowButton heir="conversation" size="xs" variant="outline" className="shrink-0 bg-background" onClick={onAdd}>
          <PlusIcon /> Add budget
        </RowButton>
      )}
      <RowButton heir="conversation" size="icon-xs" variant="ghost" aria-label="Dismiss warning" className="shrink-0" onClick={onDismiss}>
        <XIcon />
      </RowButton>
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

function SessionDetails({
  detail,
  workspace,
  onAddBudget,
  onShowRequest,
}: {
  detail: Detail
  workspace: Workspace
  onAddBudget: (() => void) | null
  onShowRequest: (id: ID) => void
}) {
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
          <dt className="text-muted-foreground">Working folder</dt>
          <dd className="min-w-0 break-all">
            <span className="font-mono">{workspacePath(s.cwd)}</span>
            {detail.context.snapshot?.cwdMissing && <span className="text-amber-800 dark:text-amber-300"> (deleted, so the agent works in /workspace)</span>}
          </dd>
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
        <TimeUsage s={s} />
        <p className="text-xs text-muted-foreground">
          {s.isScheduled
            ? "A scheduled run ends as failed when any limit is reached. A Workspace Admin can add budget while it runs; its time limit can't be changed."
            : "The agent stops and waits for you when any limit is reached. You can add budget at any time, even while it works, or change the time limit. The time limit starts again each time the agent starts working, after a message or an approval."}
        </p>
        {onAddBudget && (
          <Button variant="outline" size="sm" onClick={onAddBudget}>
            <PlusIcon /> Add budget
          </Button>
        )}
      </DetailsBlock>
      <InstructionsBlock detail={detail} workspace={workspace} />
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
      <RequestsBlock approvals={detail.approvals} onShow={onShowRequest} />
      {detail.subagentRuns.length > 0 && (
        <DetailsBlock title="Subagents">
          <SubagentList />
        </DetailsBlock>
      )}
      <DetailsBlock title="Private or untrusted content read">
        <SourcesRead sources={readSources(detail.accesses, s.workspaceRead, detail.context)} empty="Nothing so far." />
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

function RequestsBlock({ approvals, onShow }: { approvals: Approval[]; onShow: (id: ID) => void }) {
  const decided = approvals.filter((a) => a.status !== "pending").sort((a, b) => b.created.localeCompare(a.created))
  if (!decided.length) return null
  return (
    <DetailsBlock title="Past requests">
      <p className="text-xs text-muted-foreground">What the agent asked for in this session. Choose one to read it in the conversation.</p>
      <ul className="-mx-1.5 space-y-0.5">
        {decided.map((a) => {
          const summary = requestSummary(a)
          return (
            <li key={a.id}>
              <button
                type="button"
                onClick={() => onShow(a.id)}
                className="flex w-full items-start gap-2 rounded-md px-1.5 py-1 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="mt-0.5">
                  <OutcomeIcon outcome={requestOutcome(a)} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block">{approvalTitle(a)}</span>
                  {summary && <span className="block truncate text-xs text-muted-foreground">{summary}</span>}
                  <span className="block text-xs text-muted-foreground">
                    {requestOutcomeText(a)}
                    {a.decidedBy && ` by ${a.usernames[a.decidedBy]}`} · {relTime(a.decidedAt ?? a.created)}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </DetailsBlock>
  )
}

function FileLine({ path, note, workspace }: { path: string; note?: string; workspace: Workspace }) {
  return (
    <li className="flex items-center gap-1.5 text-xs">
      <FileTextIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      <Link
        to={workspaceFileUrl(workspace.id, path)}
        className="min-w-0 truncate font-mono text-muted-foreground hover:text-foreground hover:underline"
        title={path}
      >
        {relPath(path)}
      </Link>
      {note && <span className="shrink-0 text-[0.6875rem] text-muted-foreground">{note}</span>}
    </li>
  )
}

function InstructionsBlock({ detail, workspace: w }: { detail: Detail; workspace: Workspace }) {
  const db = useDb()
  const me = useMe()
  const s = detail.session
  const { snapshot, invoked } = detail.context
  const actor = snapshot?.actorUserId ?? null
  const { atStart, listed, read, later } = loadedFromWorkspace(detail.context)
  const files = [
    atStart.length ? `${atStart.length} read at the start` : "",
    listed.length ? `${listed.length} listed, ${listed.filter((path) => read.has(path)).length} of them read so far` : "",
    later.length ? `${later.length} read when a folder was opened` : "",
  ].filter(Boolean)
  const personal = snapshot?.skills.filter((skill) => skill.source === "personal").length ?? 0
  return (
    <DetailsBlock title="Instructions and skills">
      <div className="space-y-2.5 text-sm">
        {!snapshot ? (
          <p className="text-xs text-muted-foreground">
            {isTerminal(s) ? "No instructions or skills were recorded for this session." : "Instructions and skills are added with the next message."}
          </p>
        ) : (
          <>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
              <dt className="text-muted-foreground">Personal instructions</dt>
              <dd>{snapshot.userInstructions.trim() ? "Included" : "None"}</dd>
              <dt className="text-muted-foreground">Workspace instructions</dt>
              <dd>{snapshot.workspaceInstructions.trim() ? "Included" : "None"}</dd>
              <dt className="text-muted-foreground">AGENTS.md files</dt>
              <dd>{files.length ? files.join(" · ") : "None found"}</dd>
              <dt className="text-muted-foreground">Skills the agent can use</dt>
              <dd>
                {personal} personal · {snapshot.skills.length - personal} from the workspace
              </dd>
            </dl>
            {listed.length > 0 && (
              <div>
                <p className="mb-1 text-xs text-muted-foreground">
                  The agent was told these top-level folders have their own AGENTS.md, and reads each one the first time it opens a file in that folder:
                </p>
                <ul className="space-y-1">
                  {listed.map((path) => (
                    <FileLine key={path} path={path} note={read.has(path) ? "read" : "not read yet"} workspace={w} />
                  ))}
                </ul>
              </div>
            )}
            {atStart.length + later.length > 0 && (
              <ul className="space-y-1">
                {atStart.map((path) => (
                  <FileLine key={path} path={path} note="at the start" workspace={w} />
                ))}
                {later.map((path) => (
                  <FileLine key={path} path={path} note="when its folder was opened" workspace={w} />
                ))}
              </ul>
            )}
            {actor && actor !== me.id && (
              <p className="text-xs text-muted-foreground">
                The personal instructions and skills are {userName(db, actor)}&apos;s, from their last message. Sending a message switches to yours.
              </p>
            )}
            {snapshot.skills.length > 0 && (
              <details className="text-xs">
                <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                  Show the skills the agent can use ({snapshot.skills.length})
                </summary>
                <ul className="mt-1.5 space-y-1">
                  {snapshot.skills.map((skill) => (
                    <li key={`${skill.source}:${skill.path ?? skill.name}`} className="flex flex-wrap items-center gap-x-1.5">
                      {skill.source === "personal" ? (
                        <UserIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                      ) : (
                        <SparklesIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                      )}
                      <span className="font-mono">{skill.name}</span>
                      <span className="text-muted-foreground">{skill.source === "personal" ? "personal" : skill.path}</span>
                    </li>
                  ))}
                </ul>
                {snapshot.skillsOmitted > 0 && (
                  <p className="mt-1 text-muted-foreground">{plural(snapshot.skillsOmitted, "more skill")} didn&apos;t fit in the agent&apos;s list.</p>
                )}
              </details>
            )}
          </>
        )}
        {invoked.length > 0 && (
          <div>
            <p className="mb-1 text-xs font-medium text-muted-foreground">Skills started in this session</p>
            <ul className="space-y-1">
              {invoked.map((skill, i) => (
                <li key={i} className="flex flex-wrap items-center gap-1.5 text-xs">
                  <SparklesIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="font-mono">/{skill.handle}</span>
                  <span className="text-muted-foreground">{skill.source === "personal" ? "personal" : skill.path}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-xs">
          <Link to={instructionsUrl(w.id, s.cwd)} className="text-muted-foreground underline underline-offset-2 hover:text-foreground">
            See all instructions and skills in this workspace →
          </Link>
        </p>
      </div>
    </DetailsBlock>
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
  const seen = React.useRef<{ id: ID; seq: number; status: string; safety: Session["safety"]; level: number; working: Set<ID> } | null>(null)
  React.useEffect(() => {
    if (!detail?.loaded) return
    const { session, events, subagentRuns } = detail
    const previous = seen.current
    const level = budgetLevel(session)
    const working = new Set(subagentRuns.filter((r) => r.status === "running").map((r) => r.id))
    seen.current = { id: session.id, seq: events.at(-1)?.seq ?? 0, status: session.status, safety: session.safety, level, working }
    if (previous?.id !== session.id) return
    const settled = subagentRuns.filter((r) => r.executionMode === "background" && previous.working.has(r.id) && !working.has(r.id))
    const warn = !isTerminal(session) && !budgetUsedUp(session) && level > previous.level
    const reply = events.findLast((e) => e.seq > previous.seq && e.kind === "assistant_msg" && e.payload.text?.trim())
    const parts = [
      reply ? `hortus replied: ${truncate((reply.payload.text ?? "").replace(/[*_`#>|]+/g, ""), 300)}` : "",
      previous.status !== session.status ? `Session status: ${statusLabel(session)}.` : "",
      previous.safety === session.safety
        ? ""
        : previous.safety === "web_restricted" && session.safety === "off"
          ? "Web access is no longer restricted."
          : SAFETY_CHANGED[session.safety],
      warn ? `${level}% of the session's budget used.` : "",
      ...settled.map((r) => `Subagent “${r.description}”: ${progressText(r)}.`),
    ].filter(Boolean)
    if (parts.length) setMessage(parts.join(" "))
  }, [detail])
  return message
}

function SessionView({ detail, workspace: w }: { detail: Detail; workspace: Workspace }) {
  const db = useDb()
  const me = useMe()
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
  const [params, setParams] = useSearchParams()
  const showAfterClose = React.useRef<ID | null>(null)
  const revealRequest = (id: ID | null) =>
    setParams(
      (old) => {
        const next = new URLSearchParams(old)
        if (id) next.set("request", id)
        else next.delete("request")
        return next
      },
      { replace: true },
    )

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
  const outOfBudget = budgetUsedUp(s)
  const addBlocked = addBlocker(s, w, isWorkspaceAdmin(db, me, w))
  const lastEvent = detail.events.at(-1)
  const stoppedByLimit = lastEvent?.kind === "system_notice" && !!lastEvent.payload.limit
  const openAdd = () => setDialog("budget")
  const [dismissed, setDismissed] = React.useState<Warning | null>(null)
  const warning = nearLimit(s, dismissed)
  const banner = warning && <NearLimitBanner session={s} warning={warning} blocked={addBlocked} onAdd={openAdd} onDismiss={() => setDismissed(warning)} />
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
    const r = await withTakeover(async (stop) => {
      setSummarizing(true)
      const done = await compactSession(s.id, stop)
      if (!done.ok) setSummarizing(false)
      return done
    }, "summarize")
    if (r) toastResult(r, "Earlier conversation summarized")
    setSummarizing(false)
  }
  const stop = () => act(() => interruptSession(s.id), "Stopped")
  const returned = detail.pendingMessages.filter((m) => m.returned)
  const returnedKey = returned.map((m) => m.id).join()
  const taking = React.useRef(new Set<ID>())
  const takeReturned = React.useEffectEvent(async () => {
    const taken = []
    for (const m of returned.filter((m) => !taking.current.has(m.id))) {
      taking.current.add(m.id)
      const r = await takePendingMessage(s.id, m.id)
      if (r.ok) taken.push(r.value)
      else taking.current.delete(m.id)
    }
    if (!taken.length) return
    composer.current?.restore(
      taken.map((m) => m.text).join("\n\n"),
      taken.flatMap((m) => m.attachmentIds),
    )
    toast.message(
      taken.length === 1
        ? "The agent stopped before reading your waiting message, so it's back in the message box."
        : "The agent stopped before reading your waiting messages, so they're back in the message box.",
    )
  })
  React.useEffect(() => {
    if (returnedKey) void takeReturned()
  }, [returnedKey])
  const editPending = async (m: PendingMessage) => {
    const r = await takePendingMessage(s.id, m.id)
    if (r.ok) composer.current?.restore(r.value.text, r.value.attachmentIds)
    else toast.error(r.error)
  }
  const removePending = async (m: PendingMessage) => {
    if (waiting || working) composer.current?.focus()
    else scroller.current?.focus()
    const r = await takePendingMessage(s.id, m.id)
    if (!r.ok) return void toast.error(r.error)
    for (const id of r.value.attachmentIds) void deleteUpload(w.id, id)
  }
  const helpers = s.status === "waiting" ? s.activeSubagents : 0
  const stopsHelpers = helpers ? ` ${plural(helpers, "subagent")} still working in the background ${helpers === 1 ? "is" : "are"} stopped.` : ""
  const rollback = async () => {
    const confirmed = await confirm({
      title: "Go back to Plan mode?",
      description: `The agent can only read and research again. Credentials and connectors are taken away from the session, and the agent forgets its work in Execution. Files it already changed are kept.${stopsHelpers}`,
      confirmText: "Back to Plan mode",
    })
    if (confirmed) await act(() => rollbackSession(s.id, true), "Back in Plan mode")
  }
  const close = async () => {
    const confirmed = await confirm({
      title: "Close this session?",
      description: `A closed session can still be read, but not continued. Files in the workspace are kept.${stopsHelpers}`,
      confirmText: "Close session",
    })
    if (confirmed) await act(() => closeSession(s.id, true), "Session closed")
  }
  const movedToast = (moved: number) =>
    moved &&
    toast.message(`${plural(moved, "subagent")} moved to the background so the agent can read your message next. Their results come back when they finish.`)
  const sendNow = async (m: PendingMessage) => {
    composer.current?.focus()
    const r = await sendPendingNow(s.id, m.id)
    if (!r.ok) toast.error(r.error)
    else movedToast(r.value.movedToBackground)
  }
  const submit = async (text: string, attachmentIds: ID[]) => {
    pinned.current = true
    const r = await withTakeover((stop) => sendMessage(s.id, { text, attachmentIds }, stop), "send")
    if (!r) return false
    if (!r.ok) toast.error(r.error)
    else movedToast(r.value.movedToBackground)
    return r.ok
  }
  const waitingOn = hasActiveForeground(detail.subagentRuns)
  const otherDriver = !!s.currentActorUserId && s.currentActorUserId !== me.id ? userName(db, s.currentActorUserId) : null
  const queuedCount = detail.pendingMessages.filter((m) => !m.returned).length
  const them = queuedCount === 1 ? "it" : "them"
  const note = summarizing
    ? "You can reply again once the summary is ready."
    : s.status === "awaiting_approval"
      ? "The agent is waiting for a decision on the request above."
      : s.isScheduled
        ? "Scheduled runs work on their own, so you can't reply here."
        : s.status === "classifier_halted"
          ? "The session is paused until someone decides the safety check above."
          : working && otherDriver
            ? `The agent is working on ${otherDriver}'s request. You can reply once it's waiting again.`
            : s.status === "queued"
              ? queueText(s)
              : s.status === "running"
                ? waitingOn
                  ? "The agent is waiting for its subagents. A message you send now moves them to the background so it can read your message."
                  : "The agent is working. A message you send now is read after its current step."
                : outOfBudget
                  ? "Add budget to continue."
                  : helpers && otherDriver
                    ? `${otherDriver}'s subagents are working in the background. Sending a message takes over the session and stops them.`
                    : helpers
                      ? "Subagents are working in the background. Keep chatting: the agent reports back when they finish."
                      : s.mode === "plan"
                        ? "Plan mode: the agent reads and researches, then asks you to approve a plan."
                        : "Execution mode: the agent can change files and use the internet."

  return (
    <SubagentProvider session={s} runs={detail.subagentRuns}>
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
              {!addBlocked ? (
                <DropdownMenuItem onSelect={openAdd}>
                  <CoinsIcon /> Add budget
                </DropdownMenuItem>
              ) : (
                <UnavailableMenuItem why={addBlocked}>
                  <CoinsIcon /> Add budget
                </UnavailableMenuItem>
              )}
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
                <DropdownMenuItem variant="destructive" onSelect={() => void confirmAbort(s, detail.pendingMessages.length)}>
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
        {s.cwd && (
          <Pill
            icon={<FolderOpenIcon />}
            focusable
            tone={detail.context.snapshot?.cwdMissing ? "amber" : "neutral"}
            title={
              detail.context.snapshot?.cwdMissing
                ? `${workspacePath(s.cwd)} no longer exists, so the agent works in /workspace.`
                : `The agent works in ${workspacePath(s.cwd)} and follows its AGENTS.md and skills. It can still open any file in /workspace.`
            }
          >
            <span className="sr-only">Working folder: </span>
            <span className="font-mono">{s.cwd}</span>
            {detail.context.snapshot?.cwdMissing && " (deleted)"}
          </Pill>
        )}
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
          {usd(s.usageUsd)} of {usd(s.budgetUsd)} budget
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
          <Transcript
            session={s}
            events={detail.events}
            approvals={detail.approvals}
            accesses={detail.accesses}
            context={detail.context}
            waitingMessages={detail.pendingMessages.length}
            scrollerRef={scroller}
            revealRequest={detail.loaded ? params.get("request") : null}
            onRevealed={() => {
              pinned.current = false
              revealRequest(null)
            }}
          />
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
          <>
            <BackgroundSubagentsBar />
            {banner}
            <EndBar
              icon={working ? <Spinner decorative className="size-4" /> : <CalendarClockIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
              action={
                s.status !== "awaiting_approval" && (
                  <RowButton heir="conversation" size="sm" variant="outline" onClick={() => void confirmAbort(s, detail.pendingMessages.length)}>
                    <BanIcon /> Abort run
                  </RowButton>
                )
              }
            >
              {s.status === "queued" ? queueText(s) : note}
            </EndBar>
          </>
        ) : (
          <>
            {outOfBudget && (
              <Callout
                tone="amber"
                title="This session used up its budget"
                action={
                  !addBlocked && (
                    <RowButton heir="conversation" size="sm" onClick={openAdd}>
                      <PlusIcon /> Add budget
                    </RowButton>
                  )
                }
              >
                Spent {usd(s.usageUsd)} of {usd(s.budgetUsd)}. {addBlocked ?? "Add budget to let the agent continue."}
              </Callout>
            )}
            {banner}
            {waiting && !outOfBudget && <BlockedNotice block={blocked} title="The agent can't continue right now" id="session-blocked" />}
            {waiting && !outOfBudget && (s.mode === "execution" || s.clean) && (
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
            <BackgroundSubagentsBar />
            <PendingMessageList
              messages={detail.pendingMessages.filter((m) => !m.returned)}
              onSendNow={s.status === "running" ? (m) => void sendNow(m) : undefined}
              sendNowHint={waitingOn ? "moves the subagents to the background" : undefined}
              note={
                working
                  ? `The agent reads ${them} when its current step is done.`
                  : s.status === "classifier_halted"
                    ? `The agent reads ${them} if it continues after the safety check above.`
                    : `The agent reads ${them} if it continues after the request above is decided.`
              }
              onEdit={waiting || working ? (m) => void editPending(m) : undefined}
              onRemove={(m) => void removePending(m)}
            />
            <Composer
              ref={composer}
              workspace={w}
              cwd={s.cwd}
              planModeHint={s.mode === "plan"}
              draftKey={s.id}
              autoFocus
              disabled={(!waiting && !working) || (working && !!otherDriver)}
              running={working}
              onStop={() => void stop()}
              stopLabel={waitingOn ? "Stop the agent and the subagents it's waiting for" : "Stop the agent"}
              sendLabel={waitingOn ? "Send: moves the subagents to the background so the agent reads it next" : undefined}
              describedBy="composer-note"
              placeholder={waiting ? "Reply to hortus…" : working ? "Add a message for the agent…" : summarizing ? "Summarizing…" : "Waiting for a decision…"}
              onSubmit={submit}
            />
            <ComposerNote id="composer-note">{note}</ComposerNote>
          </>
        )}
      </div>
      <Sheet open={detailsOpen} onOpenChange={setDetailsOpen}>
        <SheetContent
          className="flex w-full flex-col gap-0 p-0 sm:max-w-md"
          onCloseAutoFocus={(e) => {
            const id = showAfterClose.current
            showAfterClose.current = null
            if (!id) return returnFocus.onCloseAutoFocus(e)
            e.preventDefault()
            revealRequest(id)
          }}
        >
          <SheetHeader className="border-b">
            <SheetTitle>Session details</SheetTitle>
            <SheetDescription>Usage, access and what this session has read.</SheetDescription>
          </SheetHeader>
          <SessionDetails
            detail={detail}
            workspace={w}
            onAddBudget={addBlocked ? null : openAdd}
            onShowRequest={(id) => {
              showAfterClose.current = id
              setDetailsOpen(false)
            }}
          />
        </SheetContent>
      </Sheet>
      <FormDialog className="sm:max-w-lg" open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        {dialog === "rename" && <RenameSessionForm session={s} onDone={() => setDialog(null)} />}
        {dialog === "execute" && <EnterExecutionForm session={s} workspace={w} onDone={() => setDialog(null)} />}
        {dialog === "access" && <AddAccessForm session={s} workspace={w} onDone={() => setDialog(null)} />}
        {dialog === "budget" && <AddBudgetForm session={s} workspace={w} stoppedByLimit={stoppedByLimit} onDone={() => setDialog(null)} />}
        {dialog === "time" && <TimeLimitForm session={s} workspace={w} onDone={() => setDialog(null)} />}
      </FormDialog>
    </SubagentProvider>
  )
}

async function withTakeover<T>(action: (stop: boolean) => Promise<Result<T>>, verb: string): Promise<Result<T> | null> {
  const r = await action(false)
  if (r.ok || r.code !== "subagents_active") return r
  const confirmed = await confirm({
    title: "Take over this session?",
    description: `${r.error} Their results so far stay visible in the conversation.`,
    confirmText: `Take over and ${verb}`,
    destructive: true,
  })
  return confirmed ? action(true) : null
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
