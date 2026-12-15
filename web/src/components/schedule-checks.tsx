import { cn } from "cn"
import { CircleStopIcon, FlaskConicalIcon, HistoryIcon, PlayIcon, RotateCwIcon, ServerIcon } from "lucide-react"
import * as React from "react"
import { Link } from "react-router"
import { create } from "zustand"

import { checkStatusText } from "@shared/wording"
import { CopyButton, EmptyState, Pill, RowButton, toastResult, type Tone } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { useBusy } from "@/hooks/use-busy"
import { useRemote } from "@/hooks/use-remote"
import { checkSandbox, runCheck } from "@/lib/actions"
import { checkStatusLabel, checkSummary, isSkip, runResult } from "@/lib/checks"
import { elapsed, fullTime, plural, relTime, truncate } from "@/lib/format"
import { isSysAdmin, isWorkspaceAdmin, ownerLabel } from "@/lib/perms"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast, type ToastKind } from "@/lib/toast"
import type { CheckSandbox, CheckStatus, ID, Schedule, ScheduleCheckRun, Workspace } from "@/lib/types"

const useChecking = create<Record<ID, "test" | "full" | undefined>>(() => ({}))
export const useCheckRunning = (id: ID) => useChecking((running) => !!running[id])

const TOAST_KIND: Partial<Record<CheckStatus, ToastKind>> = { ok: "success", check_error: "error" }

async function runCheckNow(s: Schedule, dryRun: boolean) {
  if (useChecking.getState()[s.id]) return
  useChecking.setState({ [s.id]: dryRun ? "test" : "full" })
  try {
    const r = await runCheck(s.workspaceId, s.id, dryRun)
    if (!r.ok) return void toast.error(r.error)
    const { run } = r.value
    const tested: Partial<Record<CheckStatus, string>> = {
      ok: "Test passed",
      failed: s.checkKind === "data_source" ? "The test found new items" : "The test found a problem",
    }
    const head = (dryRun && tested[run.status]) || checkStatusText(run.status, { mode: s.mode, kind: s.checkKind })
    const detail = runResult(run)
    toast[TOAST_KIND[run.status] ?? "message"](`${head}${detail ? `: ${detail.replace(/\.$/, "")}` : ""}.${dryRun ? " A test never starts anything." : ""}`)
  } finally {
    useChecking.setState({ [s.id]: undefined })
  }
}

export const canTest = (admin: boolean, s: Schedule) => s.checkKind !== "none" && (s.enabled || admin)

export function CheckButton({ schedule: s, full, named }: { schedule: Schedule; full?: boolean; named?: boolean }) {
  const running = useChecking((all) => all[s.id])
  const busy = !!running && (named || running === (full ? "full" : "test"))
  const label = full ? "Run full check" : "Test check"
  return (
    <Button
      variant="outline"
      size="sm"
      aria-busy={busy}
      aria-disabled={!!running || undefined}
      className={cn(running && !busy && "opacity-50")}
      aria-label={named ? (busy ? `Checking ${s.name}…` : `${label} of ${s.name}`) : undefined}
      onClick={() => void (full ? runFullCheck(s) : runCheckNow(s, true))}
    >
      {busy ? <Spinner decorative /> : full ? <PlayIcon /> : <FlaskConicalIcon />} {busy ? "Checking…" : label}
    </Button>
  )
}

export async function runFullCheck(s: Schedule) {
  if (useChecking.getState()[s.id]) return
  const ok = await confirm({
    title: `Run the check of “${s.name}” now?`,
    description:
      s.mode === "script"
        ? "If it finds a problem, the Workspace Admins get a notification, just as at a scheduled time."
        : "If it finds a problem, a run may start, just as at a scheduled time. Waiting times and the daily limit still apply.",
    confirmText: "Run check",
  })
  if (ok) await runCheckNow(s, false)
}

function RunRow({ run: r, schedule: s }: { run: ScheduleCheckRun; schedule: Schedule }) {
  const result = runResult(r)
  const found = { mode: r.mode, kind: r.checkKind }
  const when = `the check at ${new Date(r.created).toLocaleString()}`
  const { label, tone } = checkStatusLabel(r.status, found)
  return (
    <li className="px-5 py-3">
      <p className="flex flex-wrap items-center gap-1.5">
        <Pill tone={tone}>{label}</Pill>
        {r.dryRun ? <Pill>Test</Pill> : r.manual ? <Pill>Run by hand</Pill> : null}
        {r.confidentiality === "PRIVATE" && (
          <Pill tone="amber" focusable title="May contain private data, for example from a credential or an internal address">
            Private
          </Pill>
        )}
        <span className="text-xs text-muted-foreground tabular-nums" title={fullTime(r.created)}>
          {relTime(r.created)}
        </span>
        {r.repeatCount > 1 && (
          <span className="text-xs text-muted-foreground" title={fullTime(r.lastSeenAt)}>
            · {r.repeatCount} times in a row, last {relTime(r.lastSeenAt)}
          </span>
        )}
      </p>
      <p className="mt-1 text-[0.8125rem]">
        {checkStatusText(r.status, found)}
        {result && <span className="text-muted-foreground"> · {result}</span>}
        {!isSkip(r.status) && r.durationMs > 0 && <span className="text-muted-foreground"> · {elapsed(r.durationMs)}</span>}
      </p>
      {r.triggeredSessionId && (
        <Link to={`/w/${s.workspaceId}/s/${r.triggeredSessionId}`} className="mt-1 inline-block text-[0.8125rem] underline underline-offset-2">
          Open the run it started
        </Link>
      )}
      {r.output && (
        <details className="mt-1.5 text-[0.8125rem]">
          <summary aria-label={`Output of ${when}: ${label}`} className="cursor-pointer text-xs text-muted-foreground">
            Output
          </summary>
          <div className="mt-1.5 flex items-start gap-1">
            <pre
              tabIndex={0}
              className="max-h-64 min-w-0 flex-1 overflow-auto rounded-lg border bg-muted/50 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {r.output}
            </pre>
            <CopyButton text={r.output} label={`Copy output of ${when}`} />
          </div>
          {r.confidentiality === "PRIVATE" && (
            <p className="mt-1 text-xs text-muted-foreground">This output may contain private data, for example from a credential or an internal address.</p>
          )}
        </details>
      )}
    </li>
  )
}

function CheckLog({ schedule: s, admin }: { schedule: Schedule; admin: boolean }) {
  const db = useDb()
  const { data, failure, reload } = useRemote<{ runs: ScheduleCheckRun[] }>(`/api/workspaces/${s.workspaceId}/schedules/${s.id}/runs`)
  const runs = data?.runs
  const full = admin && s.enabled
  const summary = checkSummary(db, s)
  const short = truncate(summary, 120)
  return (
    <>
      <DialogHeader className="border-b px-5 py-4">
        <DialogTitle tabIndex={-1} className="break-words outline-none">
          Check log: {s.name}
        </DialogTitle>
        <DialogDescription className="break-words">
          {short}
          {short === summary && "."} The last 50 checks are kept, newest first. Secret values are hidden.
        </DialogDescription>
        {short !== summary && (
          <details className="text-xs">
            <summary className="cursor-pointer text-muted-foreground">Show the whole check</summary>
            <pre
              tabIndex={0}
              className="mt-1.5 max-h-32 overflow-auto rounded-lg border bg-muted/50 px-3 py-2 font-mono leading-relaxed break-all whitespace-pre-wrap outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {summary}
            </pre>
          </details>
        )}
      </DialogHeader>
      <dl className="grid grid-cols-3 gap-2 border-b px-5 py-3 text-center">
        {[
          [s.checkKind === "data_source" ? "New-item checks in a row" : "Failed checks in a row", s.consecutiveFailures],
          ["Checks that couldn't run, in a row", s.consecutiveCheckErrors],
          [s.mode === "script" ? "Notified today (UTC)" : "Acted today (UTC)", `${s.triggersToday} of ${s.maxTriggersPerDay}`],
        ].map(([label, value]) => (
          <div key={label} className="flex flex-col-reverse">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="text-base font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {failure ? (
          <p role="alert" className="px-5 py-4 text-sm text-destructive">
            {failure.error}{" "}
            <Button variant="link" className="h-auto p-0" onClick={reload}>
              Try again
            </Button>
          </p>
        ) : !runs ? (
          <p className="flex items-center gap-2 px-5 py-4 text-sm text-muted-foreground">
            <Spinner decorative /> Loading checks…
          </p>
        ) : runs.length === 0 ? (
          <div className="p-5">
            <EmptyState
              icon={<HistoryIcon />}
              title="No checks yet"
              description={
                s.enabled
                  ? "Checks show up here after the next scheduled time, or after you test the check."
                  : admin
                    ? "This schedule is turned off, so it doesn't check by itself. Test the check to see what it finds."
                    : "This schedule is turned off, so nothing is checked until a Workspace Admin turns it on."
              }
            />
          </div>
        ) : (
          <ul className="divide-y" aria-label="Checks, newest first">
            {runs.map((r) => (
              <RunRow key={r.id} run={r} schedule={s} />
            ))}
          </ul>
        )}
      </div>
      {(full || canTest(admin, s)) && (
        <DialogFooter className="m-0 flex-row flex-wrap justify-end gap-2 border-t px-5 py-3">
          {full && <CheckButton schedule={s} full />}
          {canTest(admin, s) && <CheckButton schedule={s} />}
        </DialogFooter>
      )}
    </>
  )
}

export const checkLogButtonId = (id: ID) => `check-log-${id}`

export function CheckLogDialog({ schedule, admin, onClose }: { schedule: Schedule | undefined; admin: boolean; onClose: () => void }) {
  const [shown, setShown] = React.useState(schedule)
  if (schedule && schedule !== shown) setShown(schedule)
  return (
    <Dialog open={!!schedule} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex max-h-[90svh] flex-col gap-0 p-0 sm:max-w-2xl"
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          ;(e.currentTarget as HTMLElement).querySelector<HTMLElement>("[data-slot=dialog-title]")?.focus()
        }}
        onCloseAutoFocus={(e) => {
          const button = shown && document.getElementById(checkLogButtonId(shown.id))
          if (!button) return
          e.preventDefault()
          button.focus()
        }}
      >
        {shown && <CheckLog schedule={shown} admin={admin} />}
      </DialogContent>
    </Dialog>
  )
}

const SANDBOX_STATE: Record<CheckSandbox["status"], { label: string; tone: Tone }> = {
  starting: { label: "Starting", tone: "sky" },
  running: { label: "Running", tone: "emerald" },
  draining: { label: "Shutting down", tone: "neutral" },
}

function sandboxDetail(box: CheckSandbox): string {
  if (box.status === "draining") return "It finishes the checks that are running, then stops."
  if (box.status === "starting") return "Command checks run once it's up."
  return [`Since ${relTime(box.since)}`, `last check ${relTime(box.lastUsedAt)}`, box.runningChecks ? `${plural(box.runningChecks, "check")} running now` : ""]
    .filter(Boolean)
    .join(" · ")
}

function SandboxButtons({ w, box, named, heir }: { w: Workspace; box: CheckSandbox; named?: boolean; heir?: string }) {
  const [busy, run] = useBusy()
  const whose = named ? `the check sandbox of ${w.name}` : "the check sandbox"
  const cancelled = "A command check that is running now is cancelled and counts as skipped, not as a problem."
  const act = (action: "stop" | "restart") =>
    run(async () => {
      const ok = await confirm(
        action === "stop"
          ? {
              title: `Stop ${whose}?`,
              description: `${cancelled} The sandbox starts again by itself at the next command check.`,
              confirmText: "Stop",
              destructive: true,
            }
          : {
              title: `Restart ${whose}?`,
              description: `${cancelled} Temporary files outside /workspace and caches are cleared, and the next check starts a fresh sandbox.`,
              confirmText: "Restart",
            },
      )
      if (ok) toastResult(await checkSandbox(w.id, action), action === "stop" ? "Check sandbox stopped" : "Check sandbox restarted")
    })
  return (
    <span className="flex shrink-0 flex-wrap items-center gap-1.5">
      <RowButton
        variant="outline"
        size="sm"
        heir={heir}
        aria-busy={busy}
        disabled={box.status === "draining"}
        aria-label={named ? `Restart ${whose}` : undefined}
        onClick={() => void act("restart")}
      >
        <RotateCwIcon /> Restart
      </RowButton>
      <RowButton
        variant="outline"
        size="sm"
        heir={heir}
        aria-busy={busy}
        disabled={box.status === "draining"}
        aria-label={named ? `Stop ${whose}` : undefined}
        onClick={() => void act("stop")}
      >
        <CircleStopIcon /> Stop
      </RowButton>
    </span>
  )
}

export function CheckSandboxPanel({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const id = React.useId()
  const box = db.checkSandboxes.find((b) => b.workspaceId === w.id)
  if (!box && !db.schedules.some((s) => s.workspaceId === w.id && s.checkKind === "command")) return null
  const state = box ? SANDBOX_STATE[box.status] : { label: "Not running", tone: "neutral" as const }
  return (
    <section aria-labelledby={id} className="mt-6 rounded-xl border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <ServerIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 id={id} tabIndex={-1} className="flex flex-wrap items-center gap-1.5 text-sm font-medium outline-none">
            Check sandbox
            <Pill tone={state.tone} icon={box?.status === "starting" ? <Spinner decorative className="size-3" /> : undefined}>
              {state.label}
            </Pill>
          </h2>
          <p className="text-xs text-muted-foreground">{box ? sandboxDetail(box) : "It starts by itself when a command check runs."}</p>
          <p role="status" className="sr-only">
            Check sandbox: {state.label}.
          </p>
        </div>
        {box && (isWorkspaceAdmin(db, me, w) || isSysAdmin(me)) && <SandboxButtons w={w} box={box} heir={id} />}
      </div>
      <p className="mt-2 border-t pt-2 text-xs text-muted-foreground">
        Command checks of this workspace share one small sandbox. It can read and change /workspace and caches, but not uploads, and shuts down by itself when
        no checks have run for a while. Credentials picked for a command are only loaded while that command needs them.
      </p>
    </section>
  )
}

export function CheckSandboxesList() {
  const db = useDb()
  const boxes = db.checkSandboxes.filter((b) => db.workspaces.some((w) => w.id === b.workspaceId))
  if (boxes.length === 0) return <EmptyState icon={<ServerIcon />} title="No check sandboxes are running." />
  return (
    <ul className="divide-y rounded-xl border bg-card">
      {boxes.map((box) => {
        const w = db.workspaces.find((x) => x.id === box.workspaceId)!
        const state = SANDBOX_STATE[box.status]
        return (
          <li key={box.workspaceId} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <ServerIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                <Link to={`/w/${w.id}/schedules`} className="break-all hover:underline">
                  {w.name}
                </Link>
                <Pill tone={state.tone}>{state.label}</Pill>
              </p>
              <p className="text-xs text-muted-foreground">
                {ownerLabel(db, w)} · {plural(box.scheduleIds.length, "command check")} · {sandboxDetail(box)}
              </p>
            </div>
            <SandboxButtons w={w} box={box} named />
          </li>
        )
      })}
    </ul>
  )
}
