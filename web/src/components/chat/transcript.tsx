import { cn } from "cn"
import {
  ArrowRightLeftIcon,
  BookOpenIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  FileIcon,
  InfoIcon,
  MessageSquareIcon,
  ScissorsIcon,
  ShieldCheckIcon,
  ShieldXIcon,
  SparklesIcon,
  TriangleAlertIcon,
  UserIcon,
} from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { actionText } from "@shared/wording"
import { ApprovalCard } from "@/components/chat/approval-card"
import { Markdown } from "@/components/chat/markdown"
import { SubagentBatchCard, SubagentResultsCard } from "@/components/chat/subagents"
import { Callout, IntegrityBadge, PiBadge } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { bytes, clockTime, dayLabel, elapsed, fullTime, plural, truncate } from "@/lib/format"
import { userName } from "@/lib/perms"
import { toolSummary } from "@/lib/sessions"
import { workspaceFileUrl } from "@/lib/skills"
import { useDb, useMe } from "@/lib/store"
import type { Approval, EventPayload, ID, InstructionFile, Session, SessionAccess, SessionContext, SessionEvent } from "@/lib/types"

type ToolRun = {
  call: Pick<SessionEvent, "seq" | "payload" | "created">
  result?: EventPayload
  check?: EventPayload
  override?: EventPayload
  approval?: Approval
}
type Item = { key: string } & (
  | { type: "event"; event: SessionEvent }
  | { type: "tools"; runs: ToolRun[] }
  | { type: "approval"; approval: Approval }
  | { type: "subagents"; call: SessionEvent; result?: EventPayload }
)

const PAGE = 200
const OUTPUT_LIMIT = 20000

function buildItems(events: SessionEvent[], approvals: Approval[]): Item[] {
  const results = new Map<string, EventPayload>()
  const checks = new Map<string, EventPayload>()
  const overrides = new Map<string, EventPayload>()
  for (const { kind, payload } of events) {
    if (!payload.callId) continue
    if (kind === "tool_result") results.set(payload.callId, payload)
    else if (kind === "classifier_decision" && payload.override) overrides.set(payload.callId, payload)
    else if (kind === "classifier_decision" && payload.gate !== "B") checks.set(payload.callId, payload)
  }
  const byCall = new Map(approvals.filter((a) => a.payload.callId).map((a) => [a.payload.callId, a]))
  const placed = new Set<string>()
  const items: Item[] = []
  const place = (approval: Approval) => {
    placed.add(approval.id)
    items.push({ key: approval.id, type: "approval", approval })
  }
  for (const event of events) {
    if (event.kind === "tool_result" || event.kind === "classifier_decision") continue
    if (event.kind === "workspace_context_snapshot" && !event.payload.snapshot?.handoff) continue
    if (event.kind === "assistant_msg" && !event.payload.text?.trim()) continue
    if (event.kind !== "tool_call") {
      items.push({ key: `e${event.seq}`, type: "event", event })
      continue
    }
    const callId = event.payload.callId ?? ""
    if (event.payload.name === "subagent") {
      items.push({ key: `t${event.seq}`, type: "subagents", call: event, result: results.get(callId) })
      continue
    }
    const approval = byCall.get(callId)
    if (approval && approval.kind !== "classifier_override") {
      place(approval)
      continue
    }
    const run = { call: event, result: results.get(callId), check: checks.get(callId), override: overrides.get(callId), approval }
    const last = items.at(-1)
    if (last?.type === "tools") last.runs.push(run)
    else items.push({ key: `t${event.seq}`, type: "tools", runs: [run] })
    if (approval) place(approval)
  }
  for (const approval of approvals) if (approval.status === "pending" && !placed.has(approval.id)) place(approval)
  return items
}

function runState(run: ToolRun, live: boolean, queued: boolean): { label: string; tone: string; form?: "tried" | "next" } | null {
  if (run.override) return null
  if (run.check?.allowed === false) return { label: "Blocked by safety check", tone: "text-rose-700 dark:text-rose-300", form: "tried" }
  if (!run.result)
    return !live ? { label: "Not finished", tone: "text-muted-foreground" } : queued ? { label: "Waiting", tone: "text-muted-foreground", form: "next" } : null
  if (run.result.synthetic)
    return run.result.output === "interrupted"
      ? { label: "Stopped", tone: "text-muted-foreground" }
      : { label: "Not run", tone: "text-muted-foreground", form: "tried" }
  if (run.result.refused) return { label: run.result.invalid ? "Invalid request" : "Not allowed", tone: "text-rose-700 dark:text-rose-300", form: "tried" }
  if (run.result.isError) return { label: "Failed", tone: "text-rose-700 dark:text-rose-300" }
  return null
}

const SYNTHETIC: Record<string, string> = {
  interrupted: "This was stopped before it finished. It may have been partly done.",
  voided: "This was cancelled because the session moved on.",
}

function Output({ value }: { value: string }) {
  const [all, setAll] = React.useState(false)
  const pre = React.useRef<HTMLPreElement>(null)
  const long = value.length > OUTPUT_LIMIT
  return (
    <>
      <pre ref={pre} tabIndex={0} className="max-h-80 overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap">
        {long && !all ? value.slice(0, OUTPUT_LIMIT) : value}
      </pre>
      {long && !all && (
        <Button
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          onClick={() => {
            pre.current?.focus()
            setAll(true)
          }}
        >
          Show all {Math.ceil(value.length / 1000)}k characters
        </Button>
      )}
    </>
  )
}

export function toolRunsOf(events: (Pick<SessionEvent, "seq" | "payload" | "created"> & { kind: string })[]): ToolRun[] {
  const results = new Map<string, EventPayload>()
  const checks = new Map<string, EventPayload>()
  for (const { kind, payload } of events) {
    if (!payload.callId) continue
    if (kind === "tool_result") results.set(payload.callId, payload)
    else if (kind === "classifier_decision") checks.set(payload.callId, payload)
  }
  return events
    .filter((e) => e.kind === "tool_call")
    .map((call) => ({ call, result: results.get(call.payload.callId ?? ""), check: checks.get(call.payload.callId ?? "") }))
}

function ToolRow({ run, sessionId, workspaceId, live, queued }: { run: ToolRun; sessionId: string; workspaceId: string; live: boolean; queued: boolean }) {
  const db = useDb()
  const id = React.useId()
  const { name = "", args } = run.call.payload
  const blocked = run.check?.allowed === false && !run.override
  const decider = run.approval?.usernames[run.override?.userId ?? ""] ?? userName(db, run.override?.userId ?? null)
  const [open, setOpen] = React.useState(false)
  const state = runState(run, live, queued)
  const pending = !run.result && live && !state
  const { verb, target } = toolSummary(name, args, pending ? "now" : state?.form)
  const output = run.result?.output ?? ""
  const image = run.result?.image
  const injected = run.result?.injectedInstructions ?? []
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-body`}
        onClick={() => setOpen(!open)}
        className="group/tool flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[0.8125rem] text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        {pending ? (
          <Spinner className="size-3.5" role="img" aria-label="In progress" />
        ) : (
          <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} aria-hidden />
        )}
        <span className="shrink-0">{verb}</span>
        {target && <span className="min-w-0 truncate font-mono text-xs text-foreground/80">{target}</span>}
        {injected.length > 0 && (
          <span
            className="flex shrink-0 items-center gap-1 rounded-md border bg-muted/60 px-1.5 py-0.5 text-[0.6875rem]"
            title={`The agent also got ${injected.map((file) => file.path).join(", ")}`}
          >
            <BookOpenIcon className="size-3" aria-hidden />
            <span className="sr-only">and read</span> +{injected.length === 1 ? "AGENTS.md" : `${injected.length} AGENTS.md`}
          </span>
        )}
        {state && <span className={cn("ml-auto shrink-0 pl-2 text-xs font-medium", state.tone)}>{state.label}</span>}
        {run.override && <span className="ml-auto shrink-0 pl-2 text-xs">Allowed once by {decider}</span>}
      </button>
      {blocked && (
        <p className="mt-0.5 mb-1 ml-6 flex items-start gap-1.5 rounded-lg border border-rose-600/25 bg-rose-500/8 px-2.5 py-1.5 text-[0.8125rem]">
          <ShieldXIcon className="mt-0.5 size-3.5 shrink-0 text-rose-700 dark:text-rose-300" aria-hidden />
          <span className="min-w-0 break-words">{run.check?.reasoning || "The safety check gave no reason."}</span>
        </p>
      )}
      {image && (
        <a
          href={`/api/sessions/${sessionId}/blobs/${image.blobId}`}
          target="_blank"
          rel="noreferrer"
          className="mt-1 mb-1.5 ml-6 block w-fit rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <img
            src={`/api/sessions/${sessionId}/blobs/${image.blobId}`}
            alt={`Screenshot the agent took at ${clockTime(run.call.created)}`}
            loading="lazy"
            className="max-h-72 max-w-full rounded-lg border"
          />
        </a>
      )}
      <div id={`${id}-body`} hidden={!open} className="mt-1 mb-2 ml-6 space-y-1.5">
        {open && (
          <>
            <p className="text-xs text-muted-foreground">
              {clockTime(run.call.created)}
              {run.check?.allowed && " · Passed the safety check"}
            </p>
            <Output value={actionText(name, args)} />
            {run.result && (
              <>
                <p className="text-xs font-medium text-muted-foreground">{run.result.synthetic ? "Outcome" : run.result.isError ? "Error" : "Result"}</p>
                {run.result.synthetic ? (
                  <p className="text-[0.8125rem]">{SYNTHETIC[output] ?? "The agent stopped before running this."}</p>
                ) : (
                  <Output value={output || "(no output)"} />
                )}
                {injected.length > 0 && (
                  <InstructionFiles files={injected} workspaceId={workspaceId} title="Project instructions for this folder, read automatically" />
                )}
              </>
            )}
          </>
        )}
      </div>
    </li>
  )
}

function InstructionFiles({ files, workspaceId, title }: { files: InstructionFile[]; workspaceId: string; title: string }) {
  return (
    <div className="rounded-lg border bg-muted/30 px-3 py-2 text-xs">
      <p className="mb-1 flex items-center gap-1.5 font-medium text-muted-foreground">
        <BookOpenIcon className="size-3.5" aria-hidden /> {title}
      </p>
      <ul className="space-y-1">
        {files.map((file) => (
          <li key={`${file.path}:${file.sha256}`} className="flex flex-wrap items-center gap-1.5">
            <Link to={workspaceFileUrl(workspaceId, file.path)} className="font-mono underline-offset-2 hover:underline">
              {file.path}
            </Link>
            <span className="text-muted-foreground">{bytes(file.bytes)}</span>
            {file.truncatedByBudget && <span className="text-muted-foreground">(only its path: the session already holds as many instructions as it can)</span>}
          </li>
        ))}
      </ul>
    </div>
  )
}

function SkillCard({ event, session }: { event: SessionEvent; session: Session }) {
  const db = useDb()
  const me = useMe()
  const id = React.useId()
  const [open, setOpen] = React.useState(false)
  const skill = event.payload.skill!
  const injected = event.payload.injectedInstructions ?? []
  const personal = skill.source === "personal"
  return (
    <div className="rounded-xl border bg-muted/25">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-body`}
        onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 items-center gap-2 rounded-xl px-3 py-2 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {personal ? (
          <UserIcon className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />
        ) : (
          <SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className="shrink-0 text-muted-foreground">Started skill</span>
        <span className="truncate font-mono font-semibold text-foreground">/{skill.handle}</span>
        <span className="hidden truncate text-muted-foreground sm:inline">· {personal ? "personal" : skill.path}</span>
        <ChevronRightIcon className={cn("ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} aria-hidden />
      </button>
      <div id={`${id}-body`} hidden={!open}>
        {open && (
          <div className="space-y-2.5 border-t px-3.5 py-3 text-xs">
            <p className="text-muted-foreground">
              From{" "}
              {personal ? (
                event.payload.userId === me.id ? (
                  "your personal skills"
                ) : (
                  `${userName(db, event.payload.userId ?? null)}'s personal skills`
                )
              ) : (
                <Link to={workspaceFileUrl(session.workspaceId, skill.path ?? "")} className="font-mono underline-offset-2 hover:underline">
                  {skill.path}
                </Link>
              )}
            </p>
            {skill.args && (
              <p className="rounded-lg bg-muted/60 px-2.5 py-1.5">
                <span className="font-medium text-muted-foreground">Input: </span>
                <span className="font-mono break-words">{truncate(skill.args, 600)}</span>
              </p>
            )}
            {skill.argsTruncated && (
              <p className="text-muted-foreground">The input was longer than 4 KB, so the skill got the first 4 KB. The whole message is above.</p>
            )}
            {injected.length > 0 && <InstructionFiles files={injected} workspaceId={session.workspaceId} title="Project instructions read with this skill" />}
            <div className="max-h-64 overflow-y-auto rounded-lg border bg-background px-3 py-2">
              <Markdown className="!text-xs" headingBase={4}>
                {skill.bodyMd}
              </Markdown>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function Divider({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
      <span className="h-px flex-1 bg-border" aria-hidden />
      <span className="flex max-w-[85%] flex-wrap items-center justify-center gap-1.5 text-center [&>svg]:size-3.5">
        {icon}
        {children}
      </span>
      <span className="h-px flex-1 bg-border" aria-hidden />
    </div>
  )
}

function Compaction({ event }: { event: SessionEvent }) {
  const [open, setOpen] = React.useState(false)
  return (
    <div>
      <Divider icon={<ScissorsIcon aria-hidden />}>
        {event.payload.trigger === "manual" ? "Earlier conversation was summarized on request" : "Earlier conversation was summarized to make room"}
        {event.payload.summary && (
          <Button variant="link" size="sm" className="h-auto p-0 text-xs" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Hide summary" : "Show summary"}
          </Button>
        )}
      </Divider>
      {open && (
        <div className="mt-2 rounded-xl border bg-muted/30 px-4 py-3">
          <Markdown headingBase={3}>{event.payload.summary ?? ""}</Markdown>
        </div>
      )}
    </div>
  )
}

export function ToolRows({
  runs,
  sessionId,
  workspaceId,
  live,
  label = "What the agent did",
}: {
  runs: ToolRun[]
  sessionId: string
  workspaceId: string
  live: boolean
  label?: string
}) {
  const first = runs.findIndex((run) => !run.result)
  return (
    <ul aria-label={label} className="-mx-1.5">
      {runs.map((run, at) => (
        <ToolRow key={run.call.seq} run={run} sessionId={sessionId} workspaceId={workspaceId} live={live} queued={first !== -1 && at > first} />
      ))}
    </ul>
  )
}

function EventRow({ event, session }: { event: SessionEvent; session: Session }) {
  const db = useDb()
  const me = useMe()
  const p = event.payload
  if (event.kind === "workspace_context_snapshot") {
    const actor = p.snapshot?.actorUserId ?? null
    return (
      <Divider icon={<UserIcon aria-hidden />}>
        {actor === me.id ? "Now using your personal instructions and skills" : `Now using ${userName(db, actor)}'s personal instructions and skills`}
      </Divider>
    )
  }
  if (event.kind === "skill_invocation" && p.skill) return <SkillCard event={event} session={session} />
  if (event.kind === "user_msg") {
    const files = (p.attachmentIds ?? []).map((id) => db.uploads.find((u) => u.id === id)?.filename ?? "Attached file")
    return (
      <div className="flex flex-col items-end gap-1">
        <span className="px-1 text-xs text-muted-foreground">
          <span className="sr-only">{p.userId === me.id ? "You" : userName(db, p.userId ?? null)} said at </span>
          {p.userId !== me.id && <span aria-hidden>{userName(db, p.userId ?? null)} · </span>}
          <span title={fullTime(event.created)}>{clockTime(event.created)}</span>
        </span>
        {p.text && (
          <div className="max-w-[85%] rounded-3xl bg-bubble px-4 py-2.5 text-[0.9375rem] leading-relaxed break-words whitespace-pre-wrap">{p.text}</div>
        )}
        {files.length > 0 && (
          <ul className="flex max-w-[85%] flex-wrap justify-end gap-1.5" aria-label="Attachments">
            {files.map((name, i) => (
              <li key={i} className="flex min-w-0 items-center gap-1.5 rounded-xl border px-2.5 py-1 text-xs">
                <FileIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">{name}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    )
  }
  if (event.kind === "trigger_msg") {
    const channel = db.triggerChannels.find((c) => c.id === p.sourceChannelId)
    return (
      <div className="rounded-2xl border bg-muted/30 px-4 py-3">
        <p className="mb-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <MessageSquareIcon className="size-3.5" aria-hidden />
          Message from {channel?.name ?? "a chat channel"}
          {p.userId && ` · linked to ${userName(db, p.userId)}`} · <span title={fullTime(event.created)}>{clockTime(event.created)}</span>
          {p.integrity === "TAINTED" && <IntegrityBadge value="TAINTED" />}
          {p.piFlagged && <PiBadge />}
        </p>
        <p className="text-[0.9375rem] leading-relaxed break-words whitespace-pre-wrap">{p.text}</p>
      </div>
    )
  }
  if (event.kind === "assistant_msg") return <Markdown>{p.text ?? ""}</Markdown>
  if (event.kind === "mode_transition") {
    return (
      <Divider icon={<ArrowRightLeftIcon aria-hidden />}>
        {p.to === "execution" ? "Switched to Execution mode" : "Returned to Plan mode"}
        {p.userId && ` · by ${userName(db, p.userId)}`}
        {p.phaseReset &&
          (p.to === "execution"
            ? " · the agent starts fresh from the approved plan"
            : ` · the agent starts its work afresh, keeping the messages sent to it${p.reason ? " and the note below" : ""}`)}
        {p.piFlagged && <PiBadge />}
        {p.reason && <q className="w-full text-foreground/80">{p.reason}</q>}
      </Divider>
    )
  }
  if (event.kind === "context_compaction") return <Compaction event={event} />
  if (p.subtype === "subagent_results") return <SubagentResultsCard event={event} />
  if (p.check) {
    const c = p.check
    return (
      <section aria-labelledby={`check-${event.seq}`} className="rounded-2xl border bg-muted/30 px-4 py-3">
        <h2 id={`check-${event.seq}`} className="mb-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <CalendarClockIcon className="size-3.5" aria-hidden />
          <span>
            What the check of{" "}
            <Link to={`/w/${session.workspaceId}/schedules?log=${c.scheduleId}`} className="font-medium text-foreground underline underline-offset-2">
              {c.scheduleName}
            </Link>{" "}
            found
          </span>
          <span>
            · {c.result} · {elapsed(c.durationMs)}
          </span>
          <IntegrityBadge value="TAINTED" />
        </h2>
        {p.piFlagged && (
          <div className="mb-2">
            <Callout tone="amber" icon={<TriangleAlertIcon />}>
              This output may contain instructions written by someone else. The agent is told to treat it as information only.
            </Callout>
          </div>
        )}
        {p.text ? (
          <pre tabIndex={0} className="max-h-72 overflow-auto font-mono text-xs leading-relaxed whitespace-pre-wrap">
            {p.text}
          </pre>
        ) : (
          <p className="text-[0.8125rem] text-muted-foreground">The check printed nothing.</p>
        )}
      </section>
    )
  }
  if (p.followUpOf) {
    return (
      <div className="rounded-2xl border bg-muted/30 px-4 py-3">
        <p className="mb-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <CalendarClockIcon className="size-3.5" aria-hidden />
          Record of the{" "}
          <Link to={`/w/${session.workspaceId}/s/${p.followUpOf}`} className="font-medium text-foreground underline underline-offset-2">
            scheduled run
          </Link>{" "}
          this session follows up on
          <IntegrityBadge value="TAINTED" />
        </p>
        {p.piFlagged && (
          <div className="mb-2">
            <Callout tone="amber" icon={<TriangleAlertIcon />}>
              This record may contain instructions written by someone else. The agent is told to treat it as information only.
            </Callout>
          </div>
        )}
        <pre tabIndex={0} className="max-h-72 overflow-auto font-sans text-[0.8125rem] leading-relaxed whitespace-pre-wrap">
          {p.text}
        </pre>
      </div>
    )
  }
  return (
    <p className="flex items-start justify-center gap-1.5 px-4 text-center text-xs text-muted-foreground">
      <InfoIcon className="mt-px size-3.5 shrink-0" aria-hidden />
      <span>
        {p.text}
        {p.userId && ` (${userName(db, p.userId)})`}
      </span>
    </p>
  )
}

export function Transcript({
  session,
  events,
  approvals,
  accesses,
  context,
  waitingMessages,
  scrollerRef,
  revealRequest,
  onRevealed,
}: {
  session: Session
  events: SessionEvent[]
  approvals: Approval[]
  accesses: SessionAccess[]
  context: SessionContext
  waitingMessages: number
  scrollerRef: React.RefObject<HTMLElement | null>
  revealRequest: ID | null
  onRevealed: () => void
}) {
  const items = React.useMemo(() => buildItems(events, approvals), [events, approvals])
  const [shown, setShown] = React.useState(PAGE)
  const fromBottom = React.useRef<number | null>(null)
  const hidden = Math.max(0, items.length - shown)
  React.useLayoutEffect(() => {
    const el = scrollerRef.current
    if (!el || fromBottom.current === null) return
    el.scrollTop = el.scrollHeight - fromBottom.current
    fromBottom.current = null
    if (document.activeElement === document.body) el.focus({ preventScroll: true })
  }, [shown, scrollerRef])
  const revealAt = revealRequest ? items.findIndex((item) => item.key === revealRequest) : -1
  const revealed = React.useEffectEvent(onRevealed)
  React.useEffect(() => {
    if (!revealRequest) return
    if (revealAt >= 0 && revealAt < hidden) return setShown(items.length - revealAt)
    const card = scrollerRef.current?.querySelector<HTMLElement>(`[data-request="${CSS.escape(revealRequest)}"]`)
    card?.scrollIntoView({ block: "start" })
    card?.focus({ preventScroll: true })
    revealed()
  }, [revealRequest, revealAt, hidden, items.length, scrollerRef])
  const checked = events.some((e) => e.kind === "classifier_decision" && e.payload.gate !== "B" && e.mode === session.mode)
  const days = items
    .slice(hidden)
    .map((item) =>
      dayLabel(
        item.type === "event"
          ? item.event.created
          : item.type === "subagents"
            ? item.call.created
            : item.type === "tools"
              ? item.runs[0].call.created
              : item.approval.created,
      ),
    )
  return (
    <div className="space-y-5">
      {session.isScheduled && session.schedulePrompt && (
        <section aria-labelledby="run-prompt-title" className="rounded-2xl border bg-muted/30 px-4 py-3">
          <h2 id="run-prompt-title" className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <CalendarClockIcon className="size-3.5" aria-hidden /> What this scheduled run was told to do
          </h2>
          <p className="text-[0.9375rem] leading-relaxed whitespace-pre-wrap">{session.schedulePrompt}</p>
        </section>
      )}
      {hidden > 0 && (
        <div className="text-center">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              const el = scrollerRef.current
              fromBottom.current = el ? el.scrollHeight - el.scrollTop : null
              setShown(shown + PAGE)
            }}
          >
            Show earlier messages ({plural(hidden, "entry", "entries")} hidden)
          </Button>
        </div>
      )}
      {items.slice(hidden).map((item, i) => (
        <React.Fragment key={item.key}>
          {days[i] !== (days[i - 1] ?? "Today") && (
            <p className="flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
              {days[i]}
            </p>
          )}
          {item.type === "approval" ? (
            <ApprovalCard
              approval={item.approval}
              session={session}
              accesses={accesses}
              context={context}
              waitingMessages={waitingMessages}
              reveal={item.approval.id === revealRequest}
            />
          ) : item.type === "tools" ? (
            <ToolRows runs={item.runs} sessionId={session.id} workspaceId={session.workspaceId} live={session.status === "running"} />
          ) : item.type === "subagents" ? (
            <SubagentBatchCard call={item.call} result={item.result} />
          ) : (
            <EventRow event={item.event} session={session} />
          )}
        </React.Fragment>
      ))}
      {session.status === "running" && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner decorative className="size-3.5" /> Working…
          {session.safety === "on" && checked && (
            <span className="flex items-center gap-1 text-xs">
              <ShieldCheckIcon className="size-3.5" aria-hidden /> {session.mode === "plan" ? "web lookups" : "actions"} are safety-checked
            </span>
          )}
        </p>
      )}
    </div>
  )
}
