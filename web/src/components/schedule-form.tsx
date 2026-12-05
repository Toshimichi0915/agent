import { cn } from "cn"
import * as React from "react"

import { DialogForm, FieldBlock, RadioCards } from "@/components/editors"
import { envClashes, ResourceChecklist } from "@/components/sessions"
import { Callout } from "@/components/shared"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { saveSchedule } from "@/lib/actions"
import { focusSibling } from "@/lib/focus"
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
import { useDb } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { ID, Schedule, ScheduleBody, Workspace } from "@/lib/types"

type Form = Pick<ScheduleBody, "name" | "prompt" | "mode" | "tzid"> & {
  credentialIds: ID[]
  mcpServerIds: ID[]
  enabled: boolean
  repeat: Repeat
  date: string
  maxRuntimeMin: string
}

const PRESETS: [Repeat["preset"], string][] = [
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

const MAX_RUNTIME = 24 * 60

const today = () => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
}

function initial(schedule: Schedule | null): Form {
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
  }
}

function RepeatFields({ value: r, onChange, unreadable }: { value: Repeat; onChange: (r: Repeat) => void; unreadable: boolean }) {
  const set = (patch: Partial<Repeat>) => onChange({ ...r, ...patch })
  return (
    <div className="space-y-3">
      <FieldBlock label="Repeats" htmlFor="schedule-preset">
        <NativeSelect
          id="schedule-preset"
          className="w-full"
          value={r.preset}
          onChange={(e) => set({ preset: e.target.value as Repeat["preset"], interval: "1", raw: r.preset === "custom" ? r.raw : ruleFromRepeat(r) })}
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
          {(r.preset === "hourly" || r.preset === "daily") && (
            <FieldBlock label={r.preset === "hourly" ? "Every (hours)" : "Every (days)"} htmlFor="schedule-interval" className="w-28">
              <Input
                id="schedule-interval"
                type="number"
                min={1}
                max={r.preset === "hourly" ? 23 : 365}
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
          {r.preset === "hourly" ? (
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

export function ScheduleForm({ workspace, schedule, onDone }: { workspace: Workspace; schedule: Schedule | null; onDone: () => void }) {
  const db = useDb()
  const [f, setF] = React.useState(() => initial(schedule))
  const set = (patch: Partial<Form>) => setF((old) => ({ ...old, ...patch }))
  const execution = f.mode === "execution"
  const spec = { rrule: ruleFromRepeat(f.repeat), dtstart: `${f.date}T${startTime(f.repeat)}:00`, tzid: f.tzid }
  const dateProblem = f.date && !/^\d{4}-\d\d-\d\d$/.test(f.date) ? "Type a start date with a four-digit year." : null
  const unreadable = f.repeat.preset === "custom" && !repeatProblem(f.repeat) && !!f.date && !dateProblem && !ruleReadable(spec)
  const problem = repeatProblem(f.repeat) ?? dateProblem ?? (unreadable ? "This repeat rule can't be read. Check the rule above." : null)
  const upcoming = problem ? [] : nextRuns(spec, 5)
  const credentials = usableCredentials(db, workspace)
  const gone = execution ? unavailableAccess(db, workspace, f.credentialIds, f.mcpServerIds) : []
  const promptBytes = new Blob([f.prompt]).size
  const promptSize = `${promptBytes < 1024 ? "Under 1" : (promptBytes / 1024).toFixed(1)} KB of 32 KB`
  const promptProblem = promptBytes > 32 * 1024 ? `${promptSize}. Shorten it.` : null
  const runtimeProblem = whole(f.maxRuntimeMin, 1, MAX_RUNTIME) ? null : `Type a whole number of minutes from 1 to ${MAX_RUNTIME}.`
  const clash = execution && envClashes(credentials.filter((c) => f.credentialIds.includes(c.id))).length > 0
  const zones = React.useMemo(() => timeZones(f.tzid), [f.tzid])
  return (
    <DialogForm
      title={schedule ? "Edit schedule" : "New schedule"}
      description={`A schedule starts a session by itself at the times you set, and nobody can reply to a run. ${execution ? "An Execution run acts right away with the instructions and access you choose here; no person reviews it first." : "A Plan run only reads and researches; if it proposes a plan, that plan waits for a person to approve it."}`}
      submitLabel={schedule ? "Save changes" : "Create schedule"}
      canSubmit={!!f.name.trim() && !!f.prompt.trim() && !!f.date && !clash && !problem && !runtimeProblem && !promptProblem}
      save={() =>
        saveSchedule(workspace.id, schedule?.id ?? null, {
          name: f.name.trim(),
          prompt: f.prompt,
          mode: f.mode,
          credentialIds: execution ? f.credentialIds : [],
          mcpServerIds: execution ? f.mcpServerIds : [],
          ...spec,
          maxRuntimeMin: Number(f.maxRuntimeMin),
          enabled: f.enabled,
        })
      }
      onSaved={() => {
        toast.success(schedule ? "Schedule updated" : "Schedule created")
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
      <FieldBlock
        label="What each run should do"
        htmlFor="schedule-prompt"
        hint={`Write it so the agent can finish without asking anything. ${promptSize}.`}
        error={promptProblem}
      >
        <Textarea
          id="schedule-prompt"
          value={f.prompt}
          onChange={(e) => set({ prompt: e.target.value })}
          rows={5}
          placeholder="Check for outdated dependencies and write a summary to reports/dependencies.md."
        />
      </FieldBlock>
      <div className="space-y-1.5">
        <Label id="schedule-mode-label">Each run starts in</Label>
        <RadioCards idPrefix="schedule-mode" aria-labelledby="schedule-mode-label" value={f.mode} onChange={(mode) => set({ mode })} options={MODES} />
      </div>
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
          {gone.length > 0 && (
            <div className="mt-3">
              <Callout tone="amber" title="No longer available in this workspace">
                <p>Runs can't start while the schedule uses these. Untick them, or turn them back on in Workspace settings.</p>
                {gone.map((r) => (
                  <label key={r.id} className="mt-1.5 flex cursor-pointer items-center gap-2.5">
                    <Checkbox
                      checked
                      onClick={(e) => {
                        focusSibling(e.currentTarget, document.getElementById("schedule-preset"))
                        set({ credentialIds: f.credentialIds.filter((id) => id !== r.id), mcpServerIds: f.mcpServerIds.filter((id) => id !== r.id) })
                      }}
                    />
                    <span className="font-mono text-[0.8125rem]">{r.name}</span>
                  </label>
                ))}
              </Callout>
            </div>
          )}
        </div>
      )}
      <RepeatFields value={f.repeat} onChange={(repeat) => set({ repeat })} unreadable={unreadable} />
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
            <p className="mt-0.5 text-xs text-muted-foreground">Next runs: {upcoming.map((run) => runTime(run, f.tzid)).join(" · ")}</p>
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
      <FieldBlock
        label="Time limit per run (minutes)"
        htmlFor="schedule-runtime"
        hint="A run that takes longer is stopped."
        error={runtimeProblem}
        className="w-56"
      >
        <Input id="schedule-runtime" type="number" min={1} max={MAX_RUNTIME} value={f.maxRuntimeMin} onChange={(e) => set({ maxRuntimeMin: e.target.value })} />
      </FieldBlock>
      <label className="flex items-center gap-2.5 text-sm">
        <Switch checked={f.enabled} onCheckedChange={(enabled) => set({ enabled })} />
        Turned on
      </label>
      {(!f.name.trim() || !f.prompt.trim()) && (
        <p className="text-xs text-muted-foreground">Fill in the name and what each run should do to {schedule ? "save" : "create"} the schedule.</p>
      )}
    </DialogForm>
  )
}
