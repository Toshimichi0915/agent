import { cn } from "cn"
import {
  BotIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleSlashIcon,
  GlobeIcon,
  MoveDownRightIcon,
  SendIcon,
  ShieldXIcon,
  SquareIcon,
} from "lucide-react"
import * as React from "react"

import { SUBAGENT_STATUS_LABELS, subagentOutcomeText } from "@shared/wording"
import { Markdown } from "@/components/chat/markdown"
import { ToolRows, toolRunsOf } from "@/components/chat/transcript"
import { Callout, IconBtn, PiBadge, Pill, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { deliverSubagentResults, moveSubagentsToBackground, stopSubagents } from "@/lib/actions"
import { clockTime, fullTime, plural, truncate, usd } from "@/lib/format"
import { isWorkspaceAdmin, userName } from "@/lib/perms"
import { workspacePreset } from "@/lib/presets"
import { toolSummary, useSubagentEvents } from "@/lib/sessions"
import { useDb, useMe } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { EventPayload, Session, SessionEvent, SubagentRun, SubagentStatus } from "@/lib/types"

const AGENTS: Record<SubagentRun["agentName"], { label: string; description: string }> = {
  explore: {
    label: "Explore",
    description: "Searches and reads files, web pages and data sources. It can't change anything, so it's safe to run several at once.",
  },
  general: {
    label: "General",
    description:
      "Can do anything the session's current mode allows: in Plan mode it reads and researches, in Execution mode it can also edit files and run commands.",
  },
}

const FOLLOW_UP = /^Follow-up task from the agent that started you:\n\n/
const SUBSTANTIVE: SubagentStatus[] = ["completed", "max_turns_reached", "halted", "failed", "interrupted"]
const isSubstantive = (r: SubagentRun) => SUBSTANTIVE.includes(r.status)
const activeBackground = (runs: SubagentRun[]) => runs.filter((r) => r.status === "running" && r.executionMode === "background")
const activeForeground = (runs: SubagentRun[]) => runs.filter((r) => r.status === "running" && r.executionMode === "foreground")
const readyForAgent = (s: Session, runs: SubagentRun[]) =>
  runs.filter((r) => r.executionMode === "background" && !r.deliveredAt && r.actorUserId === s.currentActorUserId && isSubstantive(r))
const runDurationMs = (r: SubagentRun) => Math.max(0, (r.finished ? Date.parse(r.finished) : Date.now()) - Date.parse(r.started))

export function runTime(ms: number): string {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`
}

type Context = { session: Session; runs: SubagentRun[]; open: (runId: string) => void }
const SubagentContext = React.createContext<Context | null>(null)

const useSubagents = () => React.useContext(SubagentContext)!

export function SubagentProvider({ session, runs, children }: { session: Session; runs: SubagentRun[]; children: React.ReactNode }) {
  const [openId, setOpenId] = React.useState<string | null>(null)
  const run = openId ? runs.find((r) => r.id === openId) : undefined
  const value = React.useMemo(() => ({ session, runs, open: setOpenId }), [session, runs])
  return (
    <SubagentContext.Provider value={value}>
      {children}
      <Sheet open={!!run} onOpenChange={(open) => !open && setOpenId(null)}>
        <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">{run && <SubagentPanel run={run} />}</SheetContent>
      </Sheet>
    </SubagentContext.Provider>
  )
}

export const hasActiveForeground = (runs: SubagentRun[]) => activeForeground(runs).length > 0
export const backgroundCount = (runs: SubagentRun[]) => activeBackground(runs).length

function useTick(on: boolean) {
  const [, set] = React.useState(0)
  React.useEffect(() => {
    if (!on) return
    const timer = setInterval(() => set((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [on])
}

export function progressText(run: SubagentRun): string {
  if (run.status !== "running") return subagentOutcomeText(run.status, run.error)
  if (!run.activeTool) return `Step ${run.turnsUsed + 1} · Thinking`
  const { verb, target } = toolSummary(run.activeTool.name, run.activeTool.args, "now")
  return `Step ${Math.max(1, run.turnsUsed)} · ${verb}${target ? ` ${truncate(target.split("/").pop() || target, 28)}` : ""}`
}

function StatusIcon({ run, className, decorative }: { run: SubagentRun; className?: string; decorative?: boolean }) {
  const c = cn("size-3.5 shrink-0", className)
  const label = decorative ? undefined : SUBAGENT_STATUS_LABELS[run.status]
  if (run.status === "running") return <Spinner className={c} role="img" aria-label={label} />
  if (run.status === "completed") return <CircleCheckIcon role="img" className={cn(c, "text-emerald-600 dark:text-emerald-400")} aria-label={label} />
  if (run.status === "halted") return <ShieldXIcon role="img" className={cn(c, "text-rose-600 dark:text-rose-400")} aria-label={label} />
  if (run.status === "failed" || run.status === "max_turns_reached")
    return <CircleAlertIcon role="img" className={cn(c, "text-amber-600 dark:text-amber-400")} aria-label={label} />
  return <CircleSlashIcon role="img" className={cn(c, "text-muted-foreground")} aria-label={label} />
}

function useControls(session: Session) {
  const db = useDb()
  const me = useMe()
  const w = db.workspaces.find((x) => x.id === session.workspaceId)
  const driver = !session.isScheduled && session.currentActorUserId === me.id
  const canStop = !session.isScheduled && (driver || (!!w && isWorkspaceAdmin(db, me, w)))
  const driverName = session.currentActorUserId ? userName(db, session.currentActorUserId) : "the person driving this session"
  return { driver, canStop, driverName }
}

async function moveToBackground(sessionId: string) {
  const r = await moveSubagentsToBackground(sessionId)
  if (toastResult(r)) toast.success(r.value.moved ? "Moved to the background. The agent continues while they work." : "They had already finished.")
}

const stopOne = async (sessionId: string, run: SubagentRun) =>
  toastResult(await stopSubagents(sessionId, [run.id]), "Subagent stopped. The agent hears about it with the next message.")

function parseOutput(output: string | undefined): Record<string, unknown> {
  try {
    const value = JSON.parse(output ?? "") as unknown
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

type Shown = SubagentRun & { earlier?: boolean; outcomeUnknown?: boolean }

function RunTile({ run }: { run: Shown }) {
  const { open } = useSubagents()
  const finished = run.status !== "running"
  return (
    <li>
      <button
        type="button"
        onClick={() => open(run.id)}
        className="group/tile flex h-full w-full flex-col gap-1.5 rounded-xl border bg-background px-3 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex w-full min-w-0 items-start gap-2">
          {run.outcomeUnknown ? (
            <BotIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          ) : (
            <StatusIcon run={run} className="mt-0.5" decorative />
          )}
          <span className="min-w-0 flex-1 text-sm leading-snug font-medium break-words">{run.description}</span>
          <ChevronRightIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform group-hover/tile:translate-x-0.5" aria-hidden />
        </span>
        <span className="flex flex-wrap items-center gap-1 pl-5.5">
          <Pill>{AGENTS[run.agentName].label}</Pill>
          {run.browser && <Pill icon={<GlobeIcon />}>Browser</Pill>}
          {run.earlier ? <Pill>Given a follow-up task later</Pill> : run.resumeCount > 0 && <Pill>Follow-up task</Pill>}
          {run.piFlagged && <Pill tone="amber">May contain instructions</Pill>}
        </span>
        {!run.outcomeUnknown && (
          <span className={cn("pl-5.5 text-xs", run.status === "halted" ? "text-rose-700 dark:text-rose-300" : "text-muted-foreground")}>
            {progressText(run)}
            {finished && !run.earlier && ` · ${plural(run.turnsUsed, "step")} · ${runTime(runDurationMs(run))} · ${usd(run.usageUsd)}`}
          </span>
        )}
        {finished && run.summary && run.status !== "halted" && (
          <span className="line-clamp-2 pl-5.5 text-xs break-words text-foreground/80">{run.summary.replace(/[`*#]/g, "")}</span>
        )}
      </button>
    </li>
  )
}

export function SubagentBatchCard({ call, result }: { call: SessionEvent; result?: EventPayload }) {
  const { session, runs: all } = useSubagents()
  const { driver } = useControls(session)
  const output = parseOutput(result?.output)
  const entries = new Map(
    ["results", "launched", "running"]
      .flatMap((key) => (Array.isArray(output[key]) ? (output[key] as { run_id?: string; status?: SubagentStatus; summary?: string }[]) : []))
      .map((entry) => [entry.run_id, entry]),
  )
  const runs = all.flatMap((r): Shown[] => {
    if (r.batchId === call.payload.callId) return [r]
    const then = entries.get(r.id)
    if (!then) return []
    const known = !!then.status && then.status !== "running"
    return [{ ...r, status: known ? then.status! : r.status, summary: then.summary ?? "", activeTool: null, earlier: true, outcomeUnknown: !known }]
  })
  const running = runs.filter((r) => r.status === "running" && !r.earlier)
  const refused = !!result?.isError && !runs.length
  useTick(running.length > 0)
  const args = (call.payload.args ?? {}) as { background?: boolean; tasks?: unknown[] }
  const waitingOnThem = !args.background && !result && running.some((r) => r.executionMode === "foreground") && session.status === "running"
  const n = runs.length || (args.tasks?.length ?? 0)
  const title = refused
    ? "Couldn't start subagents"
    : waitingOnThem
      ? `Waiting for ${plural(running.length, "subagent")}`
      : args.background
        ? `Started ${plural(n, "subagent")} in the background`
        : output.detached_to_background
          ? `Moved ${plural(n, "subagent")} to the background`
          : running.length
            ? `${plural(n, "subagent")}, ${running.length} still working`
            : `Ran ${plural(n, "subagent")}`
  return (
    <section aria-label={title} className="rounded-2xl border bg-muted/30 p-1.5">
      <div className="flex flex-wrap items-center gap-2 px-2 pt-0.5 pb-1.5">
        <BotIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <h2 className="min-w-0 flex-1 text-xs font-medium text-muted-foreground">
          {title}
          <span className="font-normal"> · {clockTime(call.created)}</span>
        </h2>
        {waitingOnThem && driver && (
          <Button size="xs" variant="outline" className="bg-background" onClick={() => void moveToBackground(session.id)}>
            <MoveDownRightIcon /> Move to background
          </Button>
        )}
      </div>
      {refused ? (
        <div className="px-2 pb-1.5 text-xs text-muted-foreground">
          <p>The request didn't meet the rules for subagents, so none started. The agent was told why.</p>
          <details className="mt-1">
            <summary className="cursor-pointer rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
              What the agent was told
            </summary>
            <pre className="mt-1 font-mono text-[0.75rem] break-words whitespace-pre-wrap">{result.output}</pre>
          </details>
        </div>
      ) : result && !runs.length ? (
        <p className="px-2 pb-1.5 text-xs text-muted-foreground">No subagent was started.</p>
      ) : (
        <ul className="grid gap-1.5 sm:grid-cols-2">
          {runs.map((r) => (
            <RunTile key={r.id} run={r} />
          ))}
        </ul>
      )}
    </section>
  )
}

export function SubagentResultsCard({ event }: { event: SessionEvent }) {
  const { runs: all, open } = useSubagents()
  const [expanded, setExpanded] = React.useState(false)
  const id = React.useId()
  const runs = (event.payload.runIds ?? []).flatMap((runId) => all.filter((r) => r.id === runId))
  if (runs.length && !runs.some(isSubstantive))
    return (
      <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
        <BotIcon className="size-3.5 shrink-0" aria-hidden />
        <span>
          Told the agent that {runs.length === 1 ? `“${runs[0].description}” was` : `${plural(runs.length, "subagent")} were`} stopped ·{" "}
          {clockTime(event.created)}
        </span>
      </p>
    )
  return (
    <div className="rounded-2xl border bg-muted/30">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 rounded-2xl px-3.5 py-2.5 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <BotIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="font-medium">{plural(runs.length, "background subagent")} reported back</span> to the agent · {clockTime(event.created)}
        </span>
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} aria-hidden />
      </button>
      <ul id={id} hidden={!expanded} className="space-y-1 px-1.5 pb-1.5">
        {runs.map((r) => (
          <li key={r.id}>
            <button
              type="button"
              onClick={() => open(r.id)}
              className="flex w-full items-start gap-2 rounded-xl border bg-background px-3 py-2 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <StatusIcon run={r} className="mt-0.5" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium break-words">{r.description}</span>
                <span className="line-clamp-2 text-xs break-words text-muted-foreground">
                  {r.status === "completed" ? r.summary.replace(/[`*#]/g, "") : progressText(r)}
                </span>
              </span>
              {r.piFlagged && <PiBadge />}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function BackgroundSubagentsBar() {
  const { session, runs, open } = useSubagents()
  const { driver, canStop, driverName } = useControls(session)
  const [expanded, setExpanded] = React.useState(() => window.matchMedia("(min-width: 640px)").matches)
  const listId = React.useId()
  const running = activeBackground(runs)
  const ready = readyForAgent(session, runs)
  useTick(running.length > 0)
  if (!running.length && !ready.length) return null
  const reporting = !!session.reportAt && session.status === "waiting"
  const idle = session.status === "waiting" && !reporting && ready.length > 0
  const heading = running.length
    ? `${plural(running.length, "subagent")} working in the background`
    : `${plural(ready.length, "subagent result")} ready for the agent`
  return (
    <section aria-label="Background subagents" className="rounded-2xl border bg-muted/30 p-1.5">
      <div className="flex items-center gap-1.5 px-2 pt-0.5 pb-1.5 text-xs text-muted-foreground">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(!expanded)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <BotIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">
            {heading}
            {running.length > 0 && ready.length > 0 && ` · ${plural(ready.length, "result")} ready`}
          </span>
          <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} aria-hidden />
        </button>
        {canStop && running.length >= 2 && (
          <Button size="xs" variant="ghost" onClick={async () => toastResult(await stopSubagents(session.id), "Stopped all background subagents")}>
            <SquareIcon className="size-2.5 fill-current" /> Stop all
          </Button>
        )}
      </div>
      <ul id={listId} hidden={!expanded} className="space-y-1">
        {[...running, ...ready].map((r) => (
          <li key={r.id} className="flex items-center gap-1 rounded-xl border bg-background py-1 pr-1 pl-3 text-sm">
            <button
              type="button"
              onClick={() => open(r.id)}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              <StatusIcon run={r} />
              <span className="min-w-0 truncate font-medium">{r.description}</span>
              <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">· {AGENTS[r.agentName].label}</span>
              <span className="ml-auto max-w-[45%] shrink-0 truncate pl-2 text-xs text-muted-foreground">{progressText(r)}</span>
            </button>
            {r.browser && <Pill icon={<GlobeIcon />}>Browser</Pill>}
            {r.status === "running" && canStop && (
              <IconBtn label={`Stop “${r.description}”`} size="icon-sm" className="shrink-0" onClick={() => void stopOne(session.id, r)}>
                <SquareIcon className="size-3 fill-current" />
              </IconBtn>
            )}
          </li>
        ))}
      </ul>
      {(reporting || ready.length > 0) && (
        <div className="flex flex-wrap items-center gap-2 px-2 pt-1.5 pb-0.5 text-xs text-muted-foreground">
          <span role="status" className="min-w-0 flex-1">
            {reporting
              ? "All done. Reporting back to the agent…"
              : idle
                ? driver
                  ? "The agent hasn't seen these results yet. They're included with your next message."
                  : `The agent hasn't seen these results yet. Only ${driverName} can send them to it.`
                : session.status === "running" || session.status === "queued"
                  ? "The agent gets these results at its next step."
                  : "The agent gets these results once the request above is decided."}
          </span>
          {idle && driver && (
            <Button size="xs" onClick={async () => toastResult(await deliverSubagentResults(session.id))}>
              <SendIcon /> Send to agent
            </Button>
          )}
        </div>
      )}
    </section>
  )
}

export function SubagentList() {
  const { runs, open } = useSubagents()
  if (!runs.length) return null
  const total = runs.reduce((sum, r) => sum + r.usageUsd, 0)
  return (
    <>
      <p className="text-xs text-muted-foreground">
        {plural(runs.length, "subagent")} so far, {usd(total)} in total. Their cost is part of this session&apos;s budget.
      </p>
      <ul className="space-y-0.5">
        {[...runs].reverse().map((r) => (
          <li key={r.id}>
            <button
              type="button"
              onClick={() => open(r.id)}
              className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate">{r.description}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {AGENTS[r.agentName].label} · {progressText(r)}
                </span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {runTime(runDurationMs(r))} · {usd(r.usageUsd)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  )
}

function SubagentPanel({ run }: { run: SubagentRun }) {
  const db = useDb()
  const { session, runs } = useSubagents()
  const { driver, canStop } = useControls(session)
  const workspace = db.workspaces.find((w) => w.id === session.workspaceId)
  const live = run.status === "running"
  useTick(live)
  const { events, failure } = useSubagentEvents(session.id, run.id, live)
  const tools = toolRunsOf(events)
  const notes = events.filter((e) => e.kind === "assistant_msg" && e.payload.text?.trim() && e.payload.text.trim() !== run.summary.trim())
  const tasks = events.filter((e) => e.kind === "task_prompt")
  const waitedFor = runs.filter((r) => r.status === "running" && r.executionMode === "foreground").length
  const fastModel = workspace && workspacePreset(db, workspace).models.subagent_fast
  return (
    <>
      <SheetHeader className="border-b">
        <SheetTitle className="pr-6 break-words">{run.description}</SheetTitle>
        <SheetDescription className="flex flex-wrap items-center gap-1.5">
          <StatusIcon run={run} decorative /> {progressText(run)}
        </SheetDescription>
        {live && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {run.executionMode === "foreground" && driver && session.status === "running" && (
              <Button size="sm" variant="outline" onClick={() => void moveToBackground(session.id)}>
                <MoveDownRightIcon /> {waitedFor > 1 ? `Move all ${waitedFor} to the background` : "Move to background"}
              </Button>
            )}
            {run.executionMode === "background" && canStop && (
              <Button size="sm" variant="outline" onClick={() => void stopOne(session.id, run)}>
                <SquareIcon className="size-3 fill-current" /> Stop
              </Button>
            )}
          </div>
        )}
      </SheetHeader>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-muted-foreground">Subagent</dt>
          <dd>
            {AGENTS[run.agentName].label}
            <span className="block text-xs text-muted-foreground">{AGENTS[run.agentName].description}</span>
          </dd>
          <dt className="text-muted-foreground">Model</dt>
          <dd>{run.modelTier !== "fast" ? "The agent's model" : fastModel ? "Fast subagent model" : "The agent's model (no fast subagent model is set up)"}</dd>
          <dt className="text-muted-foreground">Folder</dt>
          <dd className="font-mono text-[0.8125rem] break-all">/workspace{run.cwd === "." ? "" : `/${run.cwd}`}</dd>
          <dt className="text-muted-foreground">How it runs</dt>
          <dd>
            {run.executionMode === "background" ? "In the background: the agent keeps going and gets the result later" : "The agent waits for its result"}
          </dd>
          <dt className="text-muted-foreground">Started</dt>
          <dd>
            {fullTime(run.started)}
            {run.actorUserId && session.currentActorUserId !== run.actorUserId && `, during ${userName(db, run.actorUserId)}'s turn`}
          </dd>
          <dt className="text-muted-foreground">Steps</dt>
          <dd className="tabular-nums">{run.turnsUsed}</dd>
          <dt className="text-muted-foreground">Time</dt>
          <dd className="tabular-nums">{runTime(runDurationMs(run))}</dd>
          <dt className="text-muted-foreground">Cost</dt>
          <dd className="tabular-nums">{usd(run.usageUsd)} (counted in the session&apos;s budget)</dd>
          {run.executionMode === "background" && run.status !== "running" && (
            <>
              <dt className="text-muted-foreground">Sent to the agent</dt>
              <dd>{run.deliveredAt ? `Yes, at ${clockTime(run.deliveredAt)}` : "Not yet"}</dd>
            </>
          )}
        </dl>
        {run.piFlagged && (
          <Callout tone="amber">
            This subagent read content that may contain instructions written by someone else. Its result is handed to the agent as information only.
          </Callout>
        )}
        {run.status === "halted" && (
          <Callout tone="rose" title="Stopped by the safety check">
            The safety check blocked too many of its actions in a row, so this subagent was stopped. The agent and any other subagents carried on. To try again,
            ask the agent to use a different approach.
          </Callout>
        )}
        <section>
          <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {tasks.length > 1 ? "Tasks from the agent" : "Task from the agent"}
          </h3>
          <div className="space-y-1.5">
            {(tasks.length ? tasks.map((e) => (e.payload.text ?? "").replace(FOLLOW_UP, "")) : [run.prompt]).map((text, i) => (
              <p key={i} className="rounded-xl bg-muted/60 px-3 py-2 text-sm break-words whitespace-pre-wrap">
                {text}
              </p>
            ))}
          </div>
        </section>
        <section>
          <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">What it did</h3>
          {failure ? (
            <p className="text-sm text-muted-foreground">{failure.error}</p>
          ) : tools.length ? (
            <ToolRows runs={tools} sessionId={session.id} workspaceId={session.workspaceId} live={live} label="What the subagent did" />
          ) : (
            <p className="text-sm text-muted-foreground">{live ? "Getting started…" : "It didn't use any tools."}</p>
          )}
          {notes.map((e) => (
            <div key={e.seq} className="mt-2">
              <Markdown>{e.payload.text ?? ""}</Markdown>
            </div>
          ))}
        </section>
        {!live && (
          <section>
            <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Result</h3>
            {run.executionMode === "background" && !run.deliveredAt && (
              <p className="mb-1.5 text-xs text-muted-foreground">
                {isSubstantive(run) ? "Waiting to be sent to the agent." : "The agent hears that it was stopped along with the next message."}
              </p>
            )}
            {run.summary ? (
              <div className="rounded-xl border px-3 py-2">
                <Markdown headingBase={4}>{run.summary}</Markdown>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">It stopped before it had a result.</p>
            )}
          </section>
        )}
      </div>
    </>
  )
}
