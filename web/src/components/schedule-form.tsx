import { cn } from "cn"
import { AlertTriangleIcon, ChevronDownIcon, SparklesIcon } from "lucide-react"
import * as React from "react"

import { startsWithSlash } from "@shared/skills"
import { cwdProblem, MAX_COMMAND_BYTES } from "@shared/web"
import { DialogForm, FieldBlock, RadioCards } from "@/components/editors"
import { envClashes, ResourceChecklist } from "@/components/sessions"
import { Callout } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { saveSchedule } from "@/lib/actions"
import { CHECK_KIND_LABEL, whenFound } from "@/lib/checks"
import { focusSibling } from "@/lib/focus"
import { listAnd, plural } from "@/lib/format"
import { unavailableAccess, usableConnectors, usableCredentials } from "@/lib/perms"
import {
  browserZone,
  describeRule,
  nextRuns,
  NO_RUNS,
  repeatFromRule,
  repeatProblem,
  ruleFromRepeat,
  ruleReadable,
  runTime,
  startTime,
  timeZones,
  WEEKDAYS,
  whole,
  type Repeat,
} from "@/lib/rrule"
import { skillLocation, useWorkspaceSkills } from "@/lib/skills"
import { confirm, useDb } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { CheckConfig, CheckKind, Credential, ID, RetriggerPolicy, Schedule, ScheduleMode, ScheduleSpec, Settings, Snapshot, Workspace } from "@/lib/types"
import { hostingOn, sitesOf } from "@/lib/web"

type Form = {
  name: string
  prompt: string
  mode: ScheduleMode
  tzid: string
  credentialIds: ID[]
  mcpServerIds: ID[]
  enabled: boolean
  repeat: Repeat
  date: string
  maxRuntimeMin: string
  checkKind: CheckKind
  checkCommand: string
  checkCwd: string
  checkTimeoutS: string
  checkCredentialIds: ID[]
  checkWebSiteId: ID
  checkDataSourceId: ID
  url: string
  method: "GET" | "HEAD"
  path: string
  statusFrom: string
  statusTo: string
  mustContain: string
  mustNotContain: string
  query: string
  triggerAfterFailures: string
  cooldownMin: string
  retriggerPolicy: RetriggerPolicy
  maxTriggersPerDay: string
}

const PRESETS: [Repeat["preset"], string][] = [
  ["minutes", "Every few minutes"],
  ["hourly", "Every few hours"],
  ["daily", "Every day or every few days"],
  ["weekly", "On days of the week"],
  ["monthly", "Once a month"],
  ["custom", "Custom rule (RRULE)"],
]
const MODES = [
  ["plan", "Plan", "Each run only reads and researches. If it proposes a plan, the plan waits for a person to approve it. Good for reports and summaries."],
  ["execution", "Execution", "Each run changes files and uses the internet right away, with the access you pick below. Nobody reviews it first."],
] as const

const KINDS: readonly (readonly [CheckKind, string, string])[] = [
  ["none", CHECK_KIND_LABEL.none, "Each run starts at the set times."],
  ["http", CHECK_KIND_LABEL.http, "Checks that a web address answers as expected."],
  ["web_site", CHECK_KIND_LABEL.web_site, "Checks that a web app hosted in this workspace answers as expected."],
  ["data_source", CHECK_KIND_LABEL.data_source, "Acts when new or changed items arrive, such as issues or messages."],
  ["command", CHECK_KIND_LABEL.command, "Runs a command in the workspace. Exit code 0 means all good."],
]
const NOTIFY = ["script", "Notify only", "The AI never runs. Instead, the Workspace Admins get a notification."] as const
const RETRIGGER = [
  ["cooldown", "Act again after the wait", "For example, keep trying to fix it while the check keeps failing."],
  ["on_transition", "Act once, until the check passes again", "Good for outages: one alert per problem."],
] as const
export const STOP_RUN = {
  title: "Stop the run in progress?",
  description: "A run this schedule started is still going. Switching to Notify only stops it now. Files it already changed are kept.",
  confirmText: "Stop run and save",
  destructive: true,
}

const MAX_RUNTIME = 24 * 60
const MAX_QUERY_BYTES = 512
const MAX_COUNT = 1_000_000
const bytes = (text: string) => new TextEncoder().encode(text).length

const today = () => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
}

function initial(schedule: Settings<ScheduleSpec> | null): Form {
  const c: CheckConfig = schedule?.checkConfig ?? {}
  const checks = {
    checkKind: schedule?.checkKind ?? "none",
    checkCommand: schedule?.checkCommand ?? "",
    checkCwd: schedule?.checkCwd ?? ".",
    checkTimeoutS: String(schedule?.checkTimeoutS ?? 30),
    checkCredentialIds: schedule?.checkCredentialIds ?? [],
    checkWebSiteId: schedule?.checkWebSiteId ?? "",
    checkDataSourceId: schedule?.checkDataSourceId ?? "",
    url: c.url ?? "",
    method: c.method ?? "GET",
    path: c.path ?? "/",
    statusFrom: String(c.expectStatus?.[0] ?? 200),
    statusTo: String(c.expectStatus?.[1] ?? 299),
    mustContain: c.expectSubstring ?? "",
    mustNotContain: c.failSubstring ?? "",
    query: c.query ?? "",
    triggerAfterFailures: String(schedule?.triggerAfterFailures ?? 1),
    cooldownMin: String(schedule?.cooldownMin ?? 15),
    retriggerPolicy: schedule?.retriggerPolicy ?? "cooldown",
    maxTriggersPerDay: String(schedule?.maxTriggersPerDay ?? 20),
  } satisfies Partial<Form>
  if (!schedule)
    return {
      name: "",
      prompt: "",
      mode: "plan",
      credentialIds: [],
      mcpServerIds: [],
      repeat: { ...repeatFromRule(""), preset: "daily", hour: "00" },
      date: today(),
      tzid: browserZone(),
      maxRuntimeMin: "30",
      enabled: true,
      ...checks,
    }
  const repeat = repeatFromRule(schedule.rrule, schedule.dtstart.slice(11, 16) || "09:00")
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    mode: schedule.mode,
    credentialIds: schedule.credentialIds,
    mcpServerIds: schedule.mcpServerIds,
    repeat,
    date: schedule.dtstart.slice(0, 10),
    tzid: schedule.tzid,
    maxRuntimeMin: String(schedule.maxRuntimeMin),
    enabled: schedule.enabled,
    ...checks,
  }
}

const dataSources = (db: Snapshot, w: Workspace) => db.dataSources.filter((d) => w.enabledDataSourceIds.includes(d.id) && d.kind !== "workspace_logs")

function checkProblems(f: Form) {
  const status = !whole(f.statusFrom, 100, 599) || !whole(f.statusTo, 100, 599) || Number(f.statusFrom) > Number(f.statusTo)
  return {
    url: f.checkKind === "http" && !/^https?:\/\/[^/?#\s]/i.test(f.url.trim()) ? "Type an address that starts with http:// or https://." : null,
    path: f.checkKind === "web_site" && !/^\/[^\s\p{Cc}]*$/u.test(f.path) ? "Type a path that starts with /, without spaces." : null,
    status:
      (f.checkKind === "http" || f.checkKind === "web_site") && status ? "Type two status codes from 100 to 599, the first no higher than the second." : null,
    query:
      f.checkKind === "data_source" && bytes(f.query) > MAX_QUERY_BYTES ? "Use at most 512 bytes. Letters outside English can take 2 to 4 bytes each." : null,
    command:
      f.checkKind === "command" && (!f.checkCommand.trim() || bytes(f.checkCommand) > MAX_COMMAND_BYTES)
        ? f.checkCommand.trim()
          ? "The command can be at most 4 KB. Put longer commands in a script file."
          : "Type the command to run."
        : null,
    cwd: f.checkKind === "command" ? cwdProblem(f.checkCwd) : null,
    pick:
      (f.checkKind === "web_site" && !f.checkWebSiteId) || (f.checkKind === "data_source" && !f.checkDataSourceId)
        ? `Choose a ${f.checkKind === "data_source" ? "data source" : "web app"}.`
        : null,
    timeout:
      f.checkKind !== "none" && f.checkKind !== "data_source" && !whole(f.checkTimeoutS, 5, 300) ? "Type a whole number of seconds from 5 to 300." : null,
    after:
      f.checkKind !== "none" && f.checkKind !== "data_source" && !whole(f.triggerAfterFailures, 1, MAX_COUNT) ? "Type a whole number of at least 1." : null,
    cooldown: f.checkKind !== "none" && !whole(f.cooldownMin, 0, MAX_COUNT) ? "Type a whole number of minutes, or 0 to act without waiting." : null,
    cap: f.checkKind !== "none" && !whole(f.maxTriggersPerDay, 1, MAX_COUNT) ? "Type a whole number of at least 1." : null,
  }
}

function checkFields(f: Form) {
  const kind = f.checkKind
  const statusRange: [number, number] = [Number(f.statusFrom), Number(f.statusTo)]
  const noBody = f.method === "HEAD" && kind === "http"
  const texts = { expectSubstring: noBody ? "" : f.mustContain, failSubstring: noBody ? "" : f.mustNotContain }
  const checkConfig: CheckConfig | null =
    kind === "http"
      ? { url: f.url.trim(), method: f.method, expectStatus: statusRange, ...texts }
      : kind === "web_site"
        ? { path: f.path, expectStatus: statusRange, ...texts }
        : kind === "data_source"
          ? { query: f.query }
          : null
  const none = kind === "none"
  return {
    checkKind: kind,
    checkCommand: kind === "command" ? f.checkCommand : "",
    checkCwd: kind === "command" ? f.checkCwd : ".",
    checkTimeoutS: none || kind === "data_source" ? 30 : Number(f.checkTimeoutS),
    checkCredentialIds: kind === "command" ? f.checkCredentialIds : [],
    checkConfig,
    checkWebSiteId: kind === "web_site" ? f.checkWebSiteId : null,
    checkDataSourceId: kind === "data_source" ? f.checkDataSourceId : null,
    triggerAfterFailures: none || kind === "data_source" ? 1 : Number(f.triggerAfterFailures),
    cooldownMin: none ? 15 : Number(f.cooldownMin),
    retriggerPolicy: none || kind === "data_source" ? "cooldown" : f.retriggerPolicy,
    maxTriggersPerDay: none ? 20 : Number(f.maxTriggersPerDay),
  } as const
}

function Gone({
  items,
  onRemove,
  fallback,
  blocks = "Runs can't start while the schedule uses these.",
}: {
  items: { id: ID; name: string }[]
  onRemove: (id: ID) => void
  fallback: string
  blocks?: string
}) {
  if (!items.length) return null
  return (
    <div className="mt-3">
      <Callout tone="amber" title="No longer available in this workspace">
        <p>{blocks} Untick them, or turn them back on in Workspace settings.</p>
        {items.map((r) => (
          <label key={r.id} className="mt-1.5 flex cursor-pointer items-center gap-2.5">
            <Checkbox
              checked
              onClick={(e) => {
                focusSibling(e.currentTarget, document.getElementById(fallback))
                onRemove(r.id)
              }}
            />
            <span className="font-mono text-[0.8125rem]">{r.name}</span>
          </label>
        ))}
      </Callout>
    </div>
  )
}

function ExpectFields({ f, set, problem }: { f: Form; set: (patch: Partial<Form>) => void; problem: string | null }) {
  const head = f.checkKind === "http" && f.method === "HEAD"
  const hint = head ? "Not available with HEAD, which gets no page text." : "Plain text, matched exactly."
  return (
    <>
      <fieldset>
        <legend className="mb-1.5 text-sm font-medium">Status codes that mean all good</legend>
        <div className="flex flex-wrap items-start gap-3">
          <FieldBlock label="From" htmlFor="schedule-status-from" className="w-28">
            <Input
              id="schedule-status-from"
              type="number"
              min={100}
              max={599}
              aria-describedby={problem ? "schedule-status-error" : undefined}
              aria-invalid={!!problem || undefined}
              value={f.statusFrom}
              onChange={(e) => set({ statusFrom: e.target.value })}
            />
          </FieldBlock>
          <FieldBlock label="To" htmlFor="schedule-status-to" className="w-28">
            <Input
              id="schedule-status-to"
              type="number"
              min={100}
              max={599}
              aria-describedby={problem ? "schedule-status-error" : undefined}
              aria-invalid={!!problem || undefined}
              value={f.statusTo}
              onChange={(e) => set({ statusTo: e.target.value })}
            />
          </FieldBlock>
        </div>
        {problem && (
          <p id="schedule-status-error" role="alert" className="mt-1.5 text-xs text-destructive">
            {problem}
          </p>
        )}
        <p className="mt-1.5 text-xs text-muted-foreground">
          200 to 299 means any success.{" "}
          {f.checkKind === "http"
            ? "Up to 3 redirects are followed, and the last answer counts."
            : "Redirects aren't followed, so a redirect counts with its own code."}
        </p>
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-2">
        <FieldBlock label="Answer must contain (optional)" htmlFor="schedule-must-contain" hint={hint}>
          <Input
            id="schedule-must-contain"
            className="font-mono text-[0.8125rem]"
            value={head ? "" : f.mustContain}
            disabled={head}
            onChange={(e) => set({ mustContain: e.target.value })}
          />
        </FieldBlock>
        <FieldBlock label="Answer must not contain (optional)" htmlFor="schedule-must-not-contain" hint={hint}>
          <Input
            id="schedule-must-not-contain"
            className="font-mono text-[0.8125rem]"
            value={head ? "" : f.mustNotContain}
            disabled={head}
            onChange={(e) => set({ mustNotContain: e.target.value })}
          />
        </FieldBlock>
      </div>
    </>
  )
}

function CheckFields({
  f,
  set,
  workspace,
  credentials,
  problems,
}: {
  f: Form
  set: (patch: Partial<Form>) => void
  workspace: Workspace
  credentials: Credential[]
  problems: ReturnType<typeof checkProblems>
}) {
  const db = useDb()
  const sites = sitesOf(db, workspace.id)
  const sources = dataSources(db, workspace)
  const offSource =
    f.checkKind === "data_source" && f.checkDataSourceId && !sources.some((d) => d.id === f.checkDataSourceId)
      ? (db.dataSources.find((d) => d.id === f.checkDataSourceId)?.name ?? "A data source you can't see")
      : null
  const gone = unavailableAccess(db, workspace, f.checkCredentialIds, [])
  if (f.checkKind === "http")
    return (
      <>
        <div className="flex flex-wrap items-start gap-3">
          <FieldBlock label="Method" htmlFor="schedule-method" className="w-56" hint="HEAD checks only the status code, not the page text.">
            <NativeSelect id="schedule-method" className="w-28" value={f.method} onChange={(e) => set({ method: e.target.value as Form["method"] })}>
              <NativeSelectOption value="GET">GET</NativeSelectOption>
              <NativeSelectOption value="HEAD">HEAD</NativeSelectOption>
            </NativeSelect>
          </FieldBlock>
          <FieldBlock label="Address to check" htmlFor="schedule-url" className="min-w-48 flex-1" error={f.url.trim() ? problems.url : null}>
            <Input
              id="schedule-url"
              className="font-mono text-[0.8125rem]"
              inputMode="url"
              spellCheck={false}
              placeholder="https://example.com/health"
              value={f.url}
              onChange={(e) => set({ url: e.target.value })}
            />
          </FieldBlock>
        </div>
        <ExpectFields f={f} set={set} problem={problems.status} />
        <p className="text-xs text-muted-foreground">
          hortus fetches the address from its own server, with this workspace's network rules. Addresses that need a sign-in aren't supported here; use a
          Command check with a credential instead.
        </p>
      </>
    )
  if (f.checkKind === "web_site")
    return (
      <>
        {!hostingOn(db) && <Callout tone="amber">Web hosting is turned off on this hortus server, so this check can't run.</Callout>}
        <div className="flex flex-wrap items-start gap-3">
          <FieldBlock
            label="Web app"
            htmlFor="schedule-site"
            className="min-w-48 flex-1"
            hint={sites.length ? undefined : "This workspace has no web apps yet. Add one under Web apps first."}
            error={sites.length ? problems.pick : null}
          >
            <NativeSelect id="schedule-site" className="w-full" value={f.checkWebSiteId} onChange={(e) => set({ checkWebSiteId: e.target.value })}>
              <NativeSelectOption value="" disabled>
                Choose a web app
              </NativeSelectOption>
              {sites.map((site) => (
                <NativeSelectOption key={site.id} value={site.id}>
                  {site.name}
                  {site.enabled ? "" : " (turned off)"}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </FieldBlock>
          <FieldBlock label="Path" htmlFor="schedule-path" className="w-44" error={problems.path}>
            <Input
              id="schedule-path"
              className="font-mono text-[0.8125rem]"
              spellCheck={false}
              value={f.path}
              onChange={(e) => set({ path: e.target.value })}
            />
          </FieldBlock>
        </div>
        <ExpectFields f={f} set={set} problem={problems.status} />
        <p className="text-xs text-muted-foreground">
          Works for private and public apps. If the app or its web sandbox is down, that counts as a problem. If the app is deleted or turned off, the check
          can't run.
        </p>
      </>
    )
  if (f.checkKind === "data_source")
    return (
      <>
        {offSource && (
          <Callout tone="amber" title="No longer available in this workspace">
            “{offSource}” is turned off for this workspace, so the check can't run. Choose another data source, or turn it back on in Workspace settings.
          </Callout>
        )}
        <div className="flex flex-wrap items-start gap-3">
          <FieldBlock
            label="Data source"
            htmlFor="schedule-data-source"
            className="min-w-48 flex-1"
            hint={sources.length ? undefined : "No data sources are turned on for this workspace. Turn one on in Workspace settings, under Data & access."}
            error={sources.length ? problems.pick : null}
          >
            <NativeSelect id="schedule-data-source" className="w-full" value={f.checkDataSourceId} onChange={(e) => set({ checkDataSourceId: e.target.value })}>
              <NativeSelectOption value="" disabled>
                Choose a data source
              </NativeSelectOption>
              {offSource && <NativeSelectOption value={f.checkDataSourceId}>{offSource} (turned off for this workspace)</NativeSelectOption>}
              {sources.map((d) => (
                <NativeSelectOption key={d.id} value={d.id}>
                  {d.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </FieldBlock>
          <FieldBlock label="Only items containing (optional)" htmlFor="schedule-query" className="min-w-48 flex-1" error={problems.query}>
            <Input id="schedule-query" value={f.query} onChange={(e) => set({ query: e.target.value })} placeholder="crash" />
          </FieldBlock>
        </div>
        <p className="text-xs text-muted-foreground">
          Only items that are new or changed after the schedule is saved or turned on count, so older items never set it off. New items are handled together, up
          to 25 at a time.
        </p>
      </>
    )
  if (f.checkKind === "command")
    return (
      <>
        <FieldBlock
          label="Command to run"
          htmlFor="schedule-command"
          error={f.checkCommand && problems.command}
          hint="Exit code 0 means all good and 1 to 125 means it found a problem. Any other result, such as 127 (command not found), a crash or running out of time, means the check couldn't run, and nothing is started."
        >
          <Textarea
            id="schedule-command"
            className="font-mono text-[0.8125rem]"
            rows={2}
            spellCheck={false}
            placeholder="npm run smoke-test"
            value={f.checkCommand}
            onChange={(e) => set({ checkCommand: e.target.value })}
          />
        </FieldBlock>
        <FieldBlock label="Run in folder" htmlFor="schedule-cwd" hint="Inside /workspace. Use . for the top." error={problems.cwd} className="sm:w-1/2">
          <Input
            id="schedule-cwd"
            className="font-mono text-[0.8125rem]"
            spellCheck={false}
            value={f.checkCwd}
            onChange={(e) => set({ checkCwd: e.target.value })}
          />
        </FieldBlock>
        <div>
          <p id="schedule-command-credentials" className="mb-2 text-sm font-medium">
            Credentials for the command
          </p>
          <ResourceChecklist
            credentials={credentials}
            credentialsLabelledBy="schedule-command-credentials"
            connectors={[]}
            credentialIds={f.checkCredentialIds}
            mcpServerIds={[]}
            onChange={(checkCredentialIds) => set({ checkCredentialIds })}
            empty="No credentials are turned on for this workspace. You can turn them on in Workspace settings, under Data & access."
          />
          <p className="mt-1.5 text-xs text-muted-foreground">
            Only the command gets these, never the AI. A browser login is saved to a file whose path is in HORTUS_STORAGE_STATE.
          </p>
          <Gone
            items={gone}
            fallback="schedule-cwd"
            blocks="The check can't run while it uses these."
            onRemove={(id) => set({ checkCredentialIds: f.checkCredentialIds.filter((x) => x !== id) })}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          Command checks of this workspace run in their own small sandbox, which can read and change /workspace and caches but not uploads. The command never
          uses the AI.
        </p>
      </>
    )
  return null
}

function TriggerFields({ f, set, problems }: { f: Form; set: (patch: Partial<Form>) => void; problems: ReturnType<typeof checkProblems> }) {
  const dataSource = f.checkKind === "data_source"
  return (
    <fieldset className="space-y-4 rounded-lg border px-3.5 py-3">
      <legend className="px-1 text-sm font-medium">When to act</legend>
      {!dataSource && (
        <>
          <FieldBlock
            label="Act after this many failed checks in a row"
            htmlFor="schedule-after"
            hint="Use 2 or more to ignore one-off blips."
            error={problems.after}
            className="w-72 max-w-full"
          >
            <Input
              id="schedule-after"
              type="number"
              min={1}
              value={f.triggerAfterFailures}
              onChange={(e) => set({ triggerAfterFailures: e.target.value })}
              className="w-28"
            />
          </FieldBlock>
          <div className="space-y-1.5">
            <Label id="schedule-retrigger-label">If the problem continues after acting</Label>
            <RadioCards
              idPrefix="schedule-retrigger"
              aria-labelledby="schedule-retrigger-label"
              value={f.retriggerPolicy}
              onChange={(retriggerPolicy) => set({ retriggerPolicy })}
              options={RETRIGGER}
              className="grid gap-2 sm:grid-cols-2"
            />
          </div>
        </>
      )}
      <div className="flex flex-wrap items-start gap-3">
        <FieldBlock
          label="Wait between actions (minutes)"
          htmlFor="schedule-cooldown"
          error={problems.cooldown}
          hint={dataSource ? "Items that arrive sooner are handled together after the wait." : undefined}
          className="w-56"
        >
          <Input id="schedule-cooldown" type="number" min={0} value={f.cooldownMin} onChange={(e) => set({ cooldownMin: e.target.value })} />
        </FieldBlock>
        <FieldBlock label="Act at most (times a day)" htmlFor="schedule-cap" error={problems.cap} hint="Days are counted in UTC." className="w-56">
          <Input id="schedule-cap" type="number" min={1} value={f.maxTriggersPerDay} onChange={(e) => set({ maxTriggersPerDay: e.target.value })} />
        </FieldBlock>
        {!dataSource && (
          <FieldBlock
            label="Give up on a check after (seconds)"
            htmlFor="schedule-timeout"
            error={problems.timeout}
            hint={
              f.checkKind === "command" ? "5 to 300. A command that runs longer counts as couldn't run." : "5 to 300. No answer in time counts as a problem."
            }
            className="w-56"
          >
            <Input id="schedule-timeout" type="number" min={5} max={300} value={f.checkTimeoutS} onChange={(e) => set({ checkTimeoutS: e.target.value })} />
          </FieldBlock>
        )}
      </div>
    </fieldset>
  )
}

function RepeatFields({
  value: r,
  onChange,
  unreadable,
  tooOften,
  minMinutes,
  hint,
}: {
  value: Repeat
  onChange: (r: Repeat) => void
  unreadable: boolean
  tooOften: string | null
  minMinutes: number
  hint: string
}) {
  const set = (patch: Partial<Repeat>) => onChange({ ...r, ...patch })
  return (
    <div className="space-y-3">
      <FieldBlock label="Repeats" htmlFor="schedule-preset" hint={hint}>
        <NativeSelect
          id="schedule-preset"
          className="w-full"
          value={r.preset}
          onChange={(e) =>
            set({
              preset: e.target.value as Repeat["preset"],
              interval: e.target.value === "minutes" ? String(minMinutes) : "1",
              raw: r.preset === "custom" ? r.raw : ruleFromRepeat(r),
            })
          }
        >
          {PRESETS.map(([value, label]) => (
            <NativeSelectOption key={value} value={value}>
              {label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </FieldBlock>
      {r.preset === "custom" ? (
        <FieldBlock
          label="Rule"
          htmlFor="schedule-rrule"
          hint="An iCalendar repeat rule, for example FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=9;BYMINUTE=30."
          error={unreadable ? "This rule can't be read. An example that can: FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=9;BYMINUTE=30." : null}
        >
          <Input id="schedule-rrule" className="font-mono text-[0.8125rem]" value={r.raw} onChange={(e) => set({ raw: e.target.value })} spellCheck={false} />
        </FieldBlock>
      ) : (
        <div className="flex flex-wrap items-start gap-3">
          {(r.preset === "minutes" || r.preset === "hourly" || r.preset === "daily") && (
            <FieldBlock
              label={r.preset === "minutes" ? "Every (minutes)" : r.preset === "hourly" ? "Every (hours)" : "Every (days)"}
              htmlFor="schedule-interval"
              className={r.preset === "minutes" ? "w-36" : "w-28"}
              error={tooOften}
            >
              <Input
                id="schedule-interval"
                type="number"
                min={1}
                max={r.preset === "minutes" ? 59 : r.preset === "hourly" ? 23 : 365}
                value={r.interval}
                onChange={(e) => set({ interval: e.target.value })}
              />
            </FieldBlock>
          )}
          {r.preset === "monthly" && (
            <FieldBlock label="Day of the month" htmlFor="schedule-monthday" hint="1 to 28, so every month has it." className="w-44">
              <Input id="schedule-monthday" type="number" min={1} max={28} value={r.monthDay} onChange={(e) => set({ monthDay: e.target.value })} />
            </FieldBlock>
          )}
          {r.preset === "minutes" ? null : r.preset === "hourly" ? (
            <FieldBlock label="At minute" htmlFor="schedule-minute" className="w-28">
              <Input id="schedule-minute" type="number" min={0} max={59} value={r.minute} onChange={(e) => set({ minute: e.target.value })} />
            </FieldBlock>
          ) : (
            <FieldBlock label="At" htmlFor="schedule-time" className="w-36">
              <Input id="schedule-time" type="time" value={r.time} onChange={(e) => set({ time: e.target.value })} />
            </FieldBlock>
          )}
        </div>
      )}
      {r.preset === "weekly" && (
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium">On</legend>
          <div className="flex flex-wrap gap-1.5">
            {WEEKDAYS.map(([id, short, long]) => {
              const on = r.days.includes(id)
              return (
                <label
                  key={id}
                  className={cn(
                    "flex h-8 min-w-11 cursor-pointer items-center justify-center rounded-lg border px-2 text-sm has-focus-visible:ring-2 has-focus-visible:ring-ring",
                    on && "border-primary bg-primary font-medium text-primary-foreground",
                  )}
                >
                  <input
                    type="checkbox"
                    className="sr-only"
                    checked={on}
                    aria-label={long}
                    onChange={() => set({ days: WEEKDAYS.map(([day]) => day).filter((day) => (day === id ? !on : r.days.includes(day))) })}
                  />
                  <span aria-hidden>{short}</span>
                </label>
              )
            })}
          </div>
        </fieldset>
      )}
    </div>
  )
}

export function ScheduleForm({
  workspace,
  schedule,
  onDone,
  onDraft,
}: {
  workspace: Workspace
  schedule: (Settings<ScheduleSpec> & Partial<Pick<Schedule, "id" | "activeSessionId">>) | null
  onDone: () => void
  onDraft?: (settings: Settings<ScheduleSpec>) => void
}) {
  const db = useDb()
  const [opened] = React.useState(() => initial(schedule))
  const [f, setF] = React.useState(opened)
  const set = (patch: Partial<Form>) => setF((old) => ({ ...old, ...patch }))
  const check = f.checkKind !== "none"
  const script = f.mode === "script"
  const execution = f.mode === "execution"
  const sameTimes = !!schedule && f.repeat === opened.repeat && f.date === opened.date
  const spec = {
    rrule: sameTimes ? schedule.rrule : ruleFromRepeat(f.repeat),
    dtstart: sameTimes ? schedule.dtstart : `${f.date}T${startTime(f.repeat, schedule?.dtstart.slice(11, 16) || undefined)}:00`,
    tzid: f.tzid,
  }
  const dateProblem = f.date && !/^\d{4}-\d\d-\d\d$/.test(f.date) ? "Type a start date with a four-digit year." : null
  const unreadable = f.repeat.preset === "custom" && !repeatProblem(f.repeat) && !!f.date && !dateProblem && !ruleReadable(spec)
  const fastest = check ? db.limits.minCheckIntervalMin : db.limits.minScheduleIntervalMin
  const tooOften =
    f.enabled && f.repeat.preset === "minutes" && whole(f.repeat.interval, 1, 59) && Number(f.repeat.interval) < fastest
      ? `${check ? "With a check" : "Without a check"}, a schedule can run at most once every ${plural(fastest, "minute")}.`
      : null
  const problem = repeatProblem(f.repeat) ?? dateProblem ?? (unreadable ? "This repeat rule can't be read. Check the rule above." : null)
  const upcoming = problem ? [] : nextRuns(spec, 5)
  const credentials = usableCredentials(db, workspace)
  const gone = execution ? unavailableAccess(db, workspace, f.credentialIds, f.mcpServerIds) : []
  const promptBytes = bytes(f.prompt)
  const promptSize = `${promptBytes < 1024 ? "Under 1" : (promptBytes / 1024).toFixed(1)} KB of 32 KB`
  const workspaceSkills = useWorkspaceSkills(workspace.id, "", { live: false }).data
  const skills = (workspaceSkills?.skills ?? []).filter((skill) => skill.source === "workspace" && skill.path && (skill.userInvocable || skill.modelInvocable))
  const [skillAdded, setSkillAdded] = React.useState("")
  const addSkillLine = (path: string) => {
    set({ prompt: `${f.prompt.trimEnd()}${f.prompt.trim() ? "\n" : ""}Follow ${path}.` })
    setSkillAdded(`Added "Follow ${path}." to the prompt.`)
  }
  const promptProblem = promptBytes > 32 * 1024 ? `${promptSize}. Shorten it.` : null
  const runtimeProblem = script || whole(f.maxRuntimeMin, 1, MAX_RUNTIME) ? null : `Type a whole number of minutes from 1 to ${MAX_RUNTIME}.`
  const clash = execution && envClashes(credentials.filter((c) => f.credentialIds.includes(c.id))).length > 0
  const checkClash = f.checkKind === "command" && envClashes(credentials.filter((c) => f.checkCredentialIds.includes(c.id))).length > 0
  const problems = checkProblems(f)
  const checkProblem = Object.values(problems).some(Boolean) || checkClash
  const zones = React.useMemo(() => timeZones(f.tzid), [f.tzid])
  const setKind = (checkKind: CheckKind) => {
    const patch: Partial<Form> = { checkKind }
    if (checkKind === "none" && script) patch.mode = "plan"
    if (checkKind === "web_site" && !f.checkWebSiteId) patch.checkWebSiteId = sitesOf(db, workspace.id)[0]?.id ?? ""
    if (checkKind === "data_source" && !f.checkDataSourceId) patch.checkDataSourceId = dataSources(db, workspace)[0]?.id ?? ""
    set(patch)
  }
  const save = async () => {
    const body = {
      name: f.name.trim(),
      prompt: script ? "" : f.prompt,
      mode: f.mode,
      credentialIds: execution ? f.credentialIds : [],
      mcpServerIds: execution ? f.mcpServerIds : [],
      ...spec,
      maxRuntimeMin: whole(f.maxRuntimeMin, 1, MAX_RUNTIME) ? Number(f.maxRuntimeMin) : 30,
      enabled: f.enabled,
      ...checkFields(f),
    }
    if (onDraft) {
      onDraft(body)
      return { ok: true, value: undefined } as const
    }
    const switching = !!schedule && script && schedule.mode !== "script"
    if (switching && schedule.activeSessionId && !(await confirm(STOP_RUN))) return null
    const r = await saveSchedule(workspace.id, schedule?.id ?? null, body, switching && !!schedule.activeSessionId)
    if (r.ok || r.code !== "schedule_running" || !switching) return r
    return (await confirm(STOP_RUN)) ? saveSchedule(workspace.id, schedule.id ?? null, body, true) : null
  }
  const modes = check ? [...MODES, NOTIFY] : MODES
  const found = whenFound(f.checkKind)
  const missing = [
    !f.name.trim() && "a name",
    f.checkKind === "http" && !f.url.trim() && "the address to check",
    f.checkKind === "command" && !f.checkCommand.trim() && "the command to run",
    problems.pick && (f.checkKind === "data_source" ? "a data source" : "a web app"),
    !script && !f.prompt.trim() && "what each run should do",
  ].filter((x) => typeof x === "string")
  return (
    <DialogForm
      title={onDraft ? "Edit the requested change" : schedule ? "Edit schedule" : "New schedule"}
      description={
        script
          ? `A schedule runs its check by itself at the times you set. With Notify only, the AI never runs. ${found}, the Workspace Admins get a notification.`
          : `A schedule ${check ? `runs its check by itself at the times you set and starts a session only ${found.toLowerCase()}` : "starts a session by itself at the times you set"}, and nobody can reply to a run. ${execution ? "An Execution run acts right away with the instructions and access you choose here; no person reviews it first." : "A Plan run only reads and researches; if it proposes a plan, that plan waits for a person to approve it."}`
      }
      submitLabel={onDraft ? "Use these settings" : schedule ? "Save changes" : "Create schedule"}
      canSubmit={
        !!f.name.trim() && (script || !!f.prompt.trim()) && !!f.date && !clash && !problem && !tooOften && !runtimeProblem && !promptProblem && !checkProblem
      }
      save={save}
      onSaved={() => {
        if (!onDraft) toast.success(schedule ? "Schedule updated" : "Schedule created")
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock label="Name" htmlFor="schedule-name">
        <Input
          id="schedule-name"
          value={f.name}
          onChange={(e) => set({ name: e.target.value })}
          maxLength={64}
          placeholder="Weekly dependency report"
          autoFocus={!schedule}
        />
      </FieldBlock>
      <div className="space-y-3">
        <div>
          <Label id="schedule-check-label">Check first (optional)</Label>
          <p id="schedule-check-hint" className="mt-0.5 text-xs text-muted-foreground">
            A check runs without the AI and costs nothing. With a check, the schedule acts only when the check finds a problem.
          </p>
        </div>
        <RadioCards
          idPrefix="schedule-check"
          aria-labelledby="schedule-check-label"
          aria-describedby="schedule-check-hint"
          value={f.checkKind}
          onChange={setKind}
          options={KINDS}
          className="grid gap-2 sm:grid-cols-2"
        />
        <CheckFields f={f} set={set} workspace={workspace} credentials={credentials} problems={problems} />
        {checkClash && (
          <p role="alert" className="text-xs text-destructive">
            Two of the credentials for the command set the same variable. Untick one of them.
          </p>
        )}
        {check && <TriggerFields f={f} set={set} problems={problems} />}
      </div>
      <div className="space-y-1.5">
        <Label id="schedule-mode-label">{check ? found : "Each run starts in"}</Label>
        <RadioCards idPrefix="schedule-mode" aria-labelledby="schedule-mode-label" value={f.mode} onChange={(mode) => set({ mode })} options={modes} />
      </div>
      {!script && (
        <div className="space-y-2">
          <FieldBlock
            label="What each run should do"
            htmlFor="schedule-prompt"
            hint={`Write it so the agent can finish without asking anything.${check ? " Each run is also shown what the check found." : ""} To use a skill, name its SKILL.md file; typing /name doesn't start it here. ${promptSize}.`}
            error={promptProblem}
          >
            <Textarea
              id="schedule-prompt"
              value={f.prompt}
              onChange={(e) => set({ prompt: e.target.value })}
              rows={5}
              placeholder={
                check ? "Find out why the check failed and fix it." : "Check for outdated dependencies and write a summary to reports/dependencies.md."
              }
            />
          </FieldBlock>
          <div aria-live="polite">
            {startsWithSlash(f.prompt) && (
              <p className="flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangleIcon className="mt-px size-3.5 shrink-0" aria-hidden />
                <span>
                  Scheduled runs don&apos;t start /skills, so this is sent as plain text.{skills.length ? " Use a skill below to name its file instead." : ""}
                </span>
              </p>
            )}
            <span className="sr-only">{skillAdded}</span>
          </div>
          {skills.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="outline" size="sm">
                  <SparklesIcon /> Use a skill <ChevronDownIcon className="opacity-60" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-72 w-80 overflow-y-auto">
                <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Adds a line asking each run to follow the skill</DropdownMenuLabel>
                {skills.map((skill) => (
                  <DropdownMenuItem key={skill.prefixedHandle} onSelect={() => addSkillLine(skill.path!)} className="flex-col items-start gap-0">
                    <span className="font-mono text-[0.8125rem]">
                      {skill.name} <span className="font-sans text-xs text-muted-foreground">{skillLocation(skill)}</span>
                    </span>
                    {skill.description && <span className="line-clamp-2 text-xs text-muted-foreground">{skill.description}</span>}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      )}
      {execution && (
        <div>
          <p className="mb-2 text-sm font-medium">Access for each run</p>
          <ResourceChecklist
            credentials={credentials}
            connectors={usableConnectors(db, workspace)}
            credentialIds={f.credentialIds}
            mcpServerIds={f.mcpServerIds}
            onChange={(credentialIds, mcpServerIds) => set({ credentialIds, mcpServerIds })}
            empty="No credentials or connectors are turned on for this workspace. You can turn them on in Workspace settings, under Data & access."
          />
          <Gone
            items={gone}
            fallback="schedule-preset"
            onRemove={(id) => set({ credentialIds: f.credentialIds.filter((x) => x !== id), mcpServerIds: f.mcpServerIds.filter((x) => x !== id) })}
          />
        </div>
      )}
      <RepeatFields
        value={f.repeat}
        onChange={(repeat) => set({ repeat })}
        unreadable={unreadable}
        tooOften={tooOften}
        minMinutes={fastest}
        hint={`Without a check, at most once every ${plural(db.limits.minScheduleIntervalMin, "minute")}; with a check, as often as every ${db.limits.minCheckIntervalMin === 1 ? "minute" : plural(db.limits.minCheckIntervalMin, "minute")}.`}
      />
      <div className="flex flex-wrap gap-3">
        <FieldBlock label="Starting on" htmlFor="schedule-date" error={dateProblem} className="w-40">
          <Input id="schedule-date" type="date" value={f.date} onChange={(e) => set({ date: e.target.value })} />
        </FieldBlock>
        <FieldBlock label="Time zone" htmlFor="schedule-zone" className="min-w-0 flex-1">
          <NativeSelect id="schedule-zone" className="w-full" value={f.tzid} onChange={(e) => set({ tzid: e.target.value })}>
            {zones.map((zone) => (
              <NativeSelectOption key={zone} value={zone}>
                {zone.replaceAll("_", " ")}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </FieldBlock>
      </div>
      <div role="status" className="rounded-lg border bg-muted/30 px-3 py-2.5 text-sm">
        {upcoming.length ? (
          <>
            <p className="font-medium">{describeRule(spec)}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {check ? "Next checks" : "Next runs"}: {upcoming.map((run) => runTime(run, f.tzid)).join(" · ")}
            </p>
          </>
        ) : (
          <p className="text-destructive">
            {problem ??
              (f.date
                ? `${/COUNT=|UNTIL=/i.test(spec.rrule) ? NO_RUNS : "No runs: the repeat rule never matches a date"}. Check the rule and the start date.`
                : "Choose a start date.")}
          </p>
        )}
      </div>
      {!script && (
        <FieldBlock
          label="Time limit per run (minutes)"
          htmlFor="schedule-runtime"
          hint="A run that takes longer is stopped."
          error={runtimeProblem}
          className="w-56"
        >
          <Input
            id="schedule-runtime"
            type="number"
            min={1}
            max={MAX_RUNTIME}
            value={f.maxRuntimeMin}
            onChange={(e) => set({ maxRuntimeMin: e.target.value })}
          />
        </FieldBlock>
      )}
      <label className="flex items-center gap-2.5 text-sm">
        <Switch checked={f.enabled} onCheckedChange={(enabled) => set({ enabled })} />
        Turned on
      </label>
      {missing.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Still needed{onDraft ? "" : ` to ${schedule ? "save" : "create"} the schedule`}: {listAnd(missing)}.
        </p>
      )}
    </DialogForm>
  )
}
