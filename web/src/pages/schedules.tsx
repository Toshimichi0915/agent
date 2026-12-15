import { CalendarClockIcon, HistoryIcon, PencilIcon, PlayIcon, PlusIcon, Trash2Icon } from "lucide-react"
import type * as React from "react"
import { Link, useParams, useSearchParams } from "react-router"

import { checkStatusText, scheduleErrorText } from "@shared/wording"
import { FormDialog, useEdit } from "@/components/editors"
import { TopBar } from "@/components/layout/app-shell"
import { canTest, CheckButton, checkLogButtonId, CheckLogDialog, CheckSandboxPanel, runFullCheck, useCheckRunning } from "@/components/schedule-checks"
import { ScheduleForm } from "@/components/schedule-form"
import { BlockedNotice, ModeBadge, StatusBadge } from "@/components/sessions"
import { Callout, EmptyState, PageHeader, Pill, RowMenu, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { useBusy } from "@/hooks/use-busy"
import { deleteSchedule, saveSchedule } from "@/lib/actions"
import { CHECK_KIND_LABEL, checkStatusLabel, checkSummary, isSkip, whenFound } from "@/lib/checks"
import { useRowAction } from "@/lib/focus"
import { ACCESS_NOUN, CREDENTIAL_NOUN, fullTime, namesYouSee, plural, relTime, truncate } from "@/lib/format"
import { isMember, isWorkspaceAdmin, unavailableAccess, userName, workspaceAdminNames } from "@/lib/perms"
import { describeRule, NO_RUNS, ruleEnded, runTime } from "@/lib/rrule"
import { startBlocked, type Block } from "@/lib/sessions"
import { confirm, useDb, useMe } from "@/lib/store"
import type { CheckKind, CheckStatus, Schedule, ScheduleBody, Workspace } from "@/lib/types"
import { WorkspaceUnavailable } from "@/pages/workspace"

function RowSwitch({ heir, ...props }: React.ComponentProps<typeof Switch> & { heir: string }) {
  return <Switch {...props} {...useRowAction(undefined, heir)} />
}

const RUNS_WHILE: Record<Block["kind"], string> = {
  setup: "",
  paused:
    " No run starts until hortus is resumed, and a run already in progress ends as failed. A run that was due in the meantime starts once after resuming.",
  server_limit: " A run that starts before then ends as failed.",
  workspace_limit: " A run that starts before then ends as failed.",
}

const bodyOf = (s: Schedule): Required<ScheduleBody> => ({
  name: s.name,
  prompt: s.prompt,
  mode: s.mode,
  credentialIds: s.credentialIds,
  mcpServerIds: s.mcpServerIds,
  rrule: s.rrule,
  dtstart: s.dtstart,
  tzid: s.tzid,
  maxRuntimeMin: s.maxRuntimeMin,
  enabled: s.enabled,
  checkKind: s.checkKind,
  checkCommand: s.checkCommand,
  checkCwd: s.checkCwd,
  checkTimeoutS: s.checkTimeoutS,
  checkCredentialIds: s.checkCredentialIds,
  checkConfig: s.checkConfig,
  checkWebSiteId: s.checkWebSiteId,
  checkDataSourceId: s.checkDataSourceId,
  triggerAfterFailures: s.triggerAfterFailures,
  cooldownMin: s.cooldownMin,
  retriggerPolicy: s.retriggerPolicy,
  maxTriggersPerDay: s.maxTriggersPerDay,
})

function CheckStatusPill({ status, kind }: { status: CheckStatus; kind: CheckKind }) {
  const { label, tone } = checkStatusLabel(status, { kind })
  return (
    <Pill tone={tone} title={checkStatusText(status, { kind })} focusable>
      {label}
    </Pill>
  )
}

function ScheduleCard({
  schedule: s,
  workspace: w,
  admin,
  onEdit,
  onLog,
}: {
  schedule: Schedule
  workspace: Workspace
  admin: boolean
  onEdit: () => void
  onLog: () => void
}) {
  const db = useDb()
  const [busy, run] = useBusy()
  const runs = db.sessions.filter((x) => x.scheduleId === s.id).sort((a, b) => b.created.localeCompare(a.created))
  const active = runs.find((x) => x.id === s.activeSessionId)
  const last = runs.find((x) => x.id !== s.activeSessionId)
  const stuck = active?.status === "awaiting_approval"
  const gone = unavailableAccess(db, w, s.credentialIds, s.mcpServerIds)
  const ended = !s.enabled && ruleEnded(s)
  const access = [...db.credentials.filter((c) => s.credentialIds.includes(c.id)), ...db.mcpServers.filter((m) => s.mcpServerIds.includes(m.id))]
  const commandAccess = db.credentials.filter((c) => s.checkCredentialIds.includes(c.id))
  const check = s.checkKind !== "none"
  const script = s.mode === "script"
  const checking = useCheckRunning(s.id)
  const toggle = (enabled: boolean) =>
    run(async () => {
      toastResult(await saveSchedule(w.id, s.id, { ...bodyOf(s), enabled }), enabled ? "Schedule turned on" : "Schedule turned off")
    })
  const remove = async () => {
    const abort = {
      title: "A run is in progress",
      description: "Deleting the schedule now also stops the run that is going on. Files it already changed are kept.",
      confirmText: "Stop run and delete",
      destructive: true,
    }
    const running = !!s.activeSessionId
    if (
      !(await confirm(
        running
          ? { ...abort, title: `Delete “${s.name}” while a run is in progress?` }
          : {
              title: `Delete “${s.name}”?`,
              description: "No more runs will start. Sessions from earlier runs are kept.",
              confirmText: "Delete schedule",
              destructive: true,
            },
      ))
    )
      return
    const r = await deleteSchedule(w.id, s.id, running)
    if (r.ok || r.code !== "schedule_running") return void toastResult(r, "Schedule deleted")
    if (await confirm(abort)) toastResult(await deleteSchedule(w.id, s.id, true), "Schedule deleted")
  }
  return (
    <li className="rounded-xl border bg-card px-4 py-3.5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="flex flex-wrap items-center gap-1.5 font-medium">
            <span id={`${s.id}-name`} className="break-words">
              {s.name}
            </span>
            <ModeBadge mode={s.mode} />
            {check && <Pill>{CHECK_KIND_LABEL[s.checkKind]}</Pill>}
            {!s.enabled && <Pill tone={s.lastError ? "amber" : "neutral"}>{ended ? "Ended" : s.lastError ? "Turned off by hortus" : "Turned off"}</Pill>}
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {describeRule(s)}
            {!script && ` · up to ${s.maxRuntimeMin} min per run`}
          </p>
          {check && <p className="mt-0.5 text-sm break-words text-muted-foreground">{truncate(checkSummary(db, s), 160)}</p>}
        </div>
        {!ended && (
          <RowSwitch
            heir={`${s.id}-name`}
            checked={s.enabled}
            disabled={!admin}
            aria-disabled={busy || undefined}
            onCheckedChange={(v) => void toggle(v)}
            aria-label={`Run “${s.name}” on schedule`}
            className="mt-1"
          />
        )}
        {admin && (
          <RowMenu label={`Actions for ${s.name}`}>
            <DropdownMenuItem onSelect={onEdit}>
              <PencilIcon /> Edit
            </DropdownMenuItem>
            {check && s.enabled && (
              <DropdownMenuItem disabled={checking} onSelect={() => void runFullCheck(s)}>
                <PlayIcon /> Run full check now
              </DropdownMenuItem>
            )}
            <DropdownMenuItem variant="destructive" onSelect={() => void remove()}>
              <Trash2Icon /> Delete
            </DropdownMenuItem>
          </RowMenu>
        )}
      </div>
      {script ? (
        <p className="mt-2 rounded-lg bg-muted/50 px-3 py-2 text-[0.8125rem]">
          {whenFound(s.checkKind)}, the Workspace Admins get a notification. The AI never runs.
        </p>
      ) : (
        <div
          tabIndex={0}
          role="group"
          aria-label={`What each run of ${s.name} should do`}
          className="mt-2 max-h-24 overflow-y-auto rounded-lg bg-muted/50 px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <p className="text-[0.8125rem] whitespace-pre-wrap">{s.prompt}</p>
        </div>
      )}
      <dl className="mt-3 grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[auto_1fr]">
        {check && (
          <>
            <dt className="text-muted-foreground">Last check</dt>
            <dd className="flex flex-wrap items-center gap-1.5">
              {s.lastCheckStatus && s.lastCheckAt ? (
                <>
                  <CheckStatusPill status={s.lastCheckStatus} kind={s.checkKind} />
                  {isSkip(s.lastCheckStatus) && <span>{checkStatusText(s.lastCheckStatus, { kind: s.checkKind })} ·</span>}
                  <span title={fullTime(s.lastCheckAt)}>{relTime(s.lastCheckAt)}</span>
                  {s.consecutiveCheckErrors > 1 ? (
                    <span className="text-rose-700 dark:text-rose-300">· couldn't run {s.consecutiveCheckErrors} times in a row</span>
                  ) : s.consecutiveFailures > 1 ? (
                    <span className="text-amber-800 dark:text-amber-300">
                      · {s.checkKind === "data_source" ? "found new items" : "found a problem"} {s.consecutiveFailures} times in a row
                    </span>
                  ) : null}
                </>
              ) : (
                "Not yet"
              )}
            </dd>
            <dt className="text-muted-foreground">{script ? "Notified today" : "Acted today"}</dt>
            <dd>
              {s.triggersToday} of {plural(s.maxTriggersPerDay, "time")} allowed
            </dd>
          </>
        )}
        <dt className="text-muted-foreground">{check ? "Next checks" : "Next runs"}</dt>
        <dd>{!s.enabled && !ended ? "None while turned off" : s.upcoming.map((at) => runTime(at, s.tzid)).join(" · ") || NO_RUNS}</dd>
        {active && (
          <>
            <dt className="text-muted-foreground">{stuck ? "Waiting" : "Running now"}</dt>
            <dd className="flex flex-wrap items-center gap-1.5">
              <Link to={`/w/${w.id}/s/${active.id}`} className="font-medium underline underline-offset-2">
                {!stuck
                  ? "Open the run in progress"
                  : db.approvals.some((a) => a.sessionId === active.id && a.canDecide)
                    ? "Open the run to decide"
                    : "Open the run"}
              </Link>
              <StatusBadge session={active} />
              {stuck && <span className="w-full">Waiting for a decision. No later run starts until someone decides.</span>}
            </dd>
          </>
        )}
        <dt className="text-muted-foreground">{script ? "Last notified" : "Last run"}</dt>
        <dd className="flex flex-wrap items-center gap-1.5">
          {script ? (
            s.lastTriggerAt ? (
              <span title={fullTime(s.lastTriggerAt)}>{relTime(s.lastTriggerAt)}</span>
            ) : (
              "Not yet"
            )
          ) : last ? (
            <>
              <Link
                to={`/w/${w.id}/s/${last.id}`}
                aria-label={`Last run, ${relTime(last.created)}`}
                className="underline underline-offset-2"
                title={fullTime(last.created)}
              >
                {relTime(last.created)}
              </Link>
              <StatusBadge session={last} />
            </>
          ) : s.lastFireAt && !s.activeSessionId ? (
            <span title={fullTime(s.lastFireAt)}>{relTime(s.lastFireAt)}</span>
          ) : (
            "Not yet"
          )}
        </dd>
        {!script && (
          <>
            <dt className="text-muted-foreground">Access</dt>
            <dd>
              {namesYouSee(
                access.map((r) => r.name),
                s.credentialIds.length + s.mcpServerIds.length,
                "No credentials or connectors",
                s.mcpServerIds.length ? ACCESS_NOUN : CREDENTIAL_NOUN,
              )}
            </dd>
          </>
        )}
        {s.checkKind === "command" && (
          <>
            <dt className="text-muted-foreground">Command uses</dt>
            <dd>
              {namesYouSee(
                commandAccess.map((c) => c.name),
                s.checkCredentialIds.length,
                "No credentials",
                CREDENTIAL_NOUN,
              )}
            </dd>
          </>
        )}
        {s.createdByUserId && (
          <>
            <dt className="text-muted-foreground">Created by</dt>
            <dd>{userName(db, s.createdByUserId)}</dd>
          </>
        )}
      </dl>
      {gone.length > 0 && (
        <div className="mt-3">
          <Callout tone="amber" title={`${gone.map((r) => r.name).join(", ")} ${gone.length === 1 ? "is" : "are"} no longer available in this workspace`}>
            Runs can't start until{" "}
            {admin ? "you edit the schedule to remove what is missing, or turn it back on in Workspace settings" : "a Workspace Admin fixes this"}.
          </Callout>
        </div>
      )}
      {s.lastError && !s.enabled && (
        <div className="mt-3">
          <Callout tone="amber" title="hortus turned this schedule off">
            {scheduleErrorText(s.lastError)}
          </Callout>
        </div>
      )}
      {s.lastSkip && (
        <div className="mt-3">
          <Callout tone="amber">
            <span title={fullTime(s.lastSkip.at)}>
              Skipped {relTime(s.lastSkip.at)}: {s.lastSkip.reason}
            </span>
          </Callout>
        </div>
      )}
      {check && (
        <div className="mt-3 flex flex-wrap gap-2">
          {canTest(admin, s) && <CheckButton schedule={s} named />}
          <Button id={checkLogButtonId(s.id)} variant="outline" size="sm" aria-label={`Check log of ${s.name}`} onClick={onLog}>
            <HistoryIcon /> Check log
          </Button>
        </div>
      )}
    </li>
  )
}

export function SchedulesPage() {
  const db = useDb()
  const me = useMe()
  const { wid } = useParams()
  const edit = useEdit<Schedule>()
  const [params, setParams] = useSearchParams()
  const w = db.workspaces.find((x) => x.id === wid)
  if (!w || !isMember(db, me, w)) return <WorkspaceUnavailable workspace={w} />
  const admin = isWorkspaceAdmin(db, me, w)
  const schedules = db.schedules.filter((s) => s.workspaceId === w.id).sort((a, b) => a.name.localeCompare(b.name))
  const admins = workspaceAdminNames(db, w)
  const blocked = startBlocked(db, w)
  const logOf = schedules.find((s) => s.id === params.get("log") && s.checkKind !== "none")
  const showLog = (id: string | null) => setParams(id ? { log: id } : {}, { replace: true })
  return (
    <>
      <TopBar border>
        <span className="truncate text-sm font-medium">Schedules</span>
      </TopBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8">
          <PageHeader
            title="Schedules"
            description={`Sessions that start by themselves in ${w.name}, for example a report every Monday morning, and checks that act only when something goes wrong.${admin ? "" : ` Only a Workspace Admin${admins.length ? ` (${admins.join(", ")})` : ""} can create or change schedules.`}`}
            actions={
              admin ? (
                <Button size="sm" onClick={() => edit.open()}>
                  <PlusIcon /> New schedule
                </Button>
              ) : undefined
            }
          />
          <BlockedNotice block={blocked} title="Scheduled runs can't go ahead right now" className="mb-4">
            {blocked && RUNS_WHILE[blocked.kind]}
            {blocked && schedules.some((s) => s.mode === "script") && " Notify only schedules keep running."}
          </BlockedNotice>
          {params.get("log") && !logOf && (
            <div role="status" className="mb-4">
              <Callout
                action={
                  <Button variant="ghost" size="sm" onClick={() => showLog(null)}>
                    Dismiss
                  </Button>
                }
              >
                That schedule was deleted or no longer has a check, so there is no Check log to show.
              </Callout>
            </div>
          )}
          {schedules.length === 0 ? (
            <EmptyState
              icon={<CalendarClockIcon />}
              title="No schedules yet"
              description={
                admin
                  ? "Create one here, or ask the agent in a session to set one up for you."
                  : "A Workspace Admin can create one, or approve one that the agent proposes in a session."
              }
            />
          ) : (
            <ul className="space-y-3">
              {schedules.map((s) => (
                <ScheduleCard key={s.id} schedule={s} workspace={w} admin={admin} onEdit={() => edit.open(s)} onLog={() => showLog(s.id)} />
              ))}
            </ul>
          )}
          <CheckSandboxPanel w={w} />
        </div>
      </div>
      <CheckLogDialog schedule={logOf} admin={admin} onClose={() => showLog(null)} />
      <FormDialog {...edit.dialog}>
        <ScheduleForm key={edit.item?.id ?? "new"} workspace={w} schedule={edit.item} onDone={edit.close} />
      </FormDialog>
    </>
  )
}
