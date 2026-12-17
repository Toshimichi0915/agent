import { exitCodeHint } from "@shared/wording"
import type { Tone } from "@/components/shared"
import { plural } from "./format"
import type { CheckKind, CheckStatus, ID, ScheduleCheckRun, ScheduleMode, ScheduleSpec } from "./types"

export const CHECK_KIND_LABEL: Record<CheckKind, string> = {
  none: "No check",
  http: "Web address",
  web_site: "Web app health",
  data_source: "New items in a data source",
  command: "Command",
}

const SKIPPED = { label: "Skipped", tone: "neutral" } as const
const HELD = { label: "Didn't act", tone: "neutral" } as const

export const whenFound = (kind: CheckKind) => (kind === "data_source" ? "When new items arrive" : "When the check finds a problem")

export function checkStatusLabel(status: CheckStatus, { mode, kind }: { mode?: ScheduleMode; kind: CheckKind }): { label: string; tone: Tone } {
  const dataSource = kind === "data_source"
  const found = { label: dataSource ? "New items" : "Problem found", tone: dataSource ? "sky" : "amber" } as const
  const labels: Record<CheckStatus, { label: string; tone: Tone }> = {
    ok: { label: "All good", tone: "emerald" },
    failed: found,
    triggered: { label: `${found.label}, ${mode === "script" ? "admins notified" : mode ? "run started" : "acted"}`, tone: dataSource ? "sky" : "rose" },
    suppressed_threshold: { ...found, label: `${found.label}, waiting` },
    suppressed_overlap: HELD,
    suppressed_transition: { ...found, label: dataSource ? `${found.label}, waiting` : "Problem continues" },
    suppressed_cooldown: { ...found, label: `${found.label}, waiting` },
    suppressed_daily_cap: { ...found, label: `${found.label}, daily limit` },
    suppressed_paused: HELD,
    suppressed_budget: HELD,
    suppressed_config_invalid: HELD,
    skipped_vm_busy: SKIPPED,
    skipped_quota: SKIPPED,
    skipped_disk_low: SKIPPED,
    check_error: { label: "Couldn't run", tone: "rose" },
  }
  return labels[status]
}

const SKIPS: CheckStatus[] = [
  "suppressed_overlap",
  "suppressed_paused",
  "suppressed_budget",
  "suppressed_config_invalid",
  "skipped_vm_busy",
  "skipped_quota",
  "skipped_disk_low",
]

export const isSkip = (status: CheckStatus) => SKIPS.includes(status)

export function runResult(r: Pick<ScheduleCheckRun, "checkKind" | "status" | "exitCode" | "error">): string {
  if (isSkip(r.status) && r.exitCode === null) return ""
  if (r.checkKind === "command") {
    if (r.exitCode === null) return r.error ?? ""
    const hint = exitCodeHint(r.exitCode)
    return `Exit code ${r.exitCode}${hint ? ` (${hint})` : ""}`
  }
  const head = r.exitCode === null ? "" : r.checkKind === "data_source" ? plural(r.exitCode, "new item") : `HTTP ${r.exitCode}`
  return [head, r.error].filter(Boolean).join(" · ")
}

type Named = { id: ID; name: string }

export function checkSummary(db: { webSites: Named[]; dataSources: Named[] }, s: ScheduleSpec, hidden = "you can't see"): string {
  const c = s.checkConfig ?? {}
  const [low, high] = c.expectStatus ?? [200, 299]
  const status = low === high ? `${low}` : `${low} to ${high}`
  const text = [c.expectSubstring && `contains “${c.expectSubstring}”`, c.failSubstring && `doesn't contain “${c.failSubstring}”`].filter(Boolean)
  const expect = `answers ${status}${text.length ? ` and ${text.join(" and ")}` : ""}`
  switch (s.checkKind) {
    case "http":
      return `Checks that ${c.method ?? "GET"} ${c.url ?? ""} ${expect}`
    case "web_site": {
      const site = db.webSites.find((x) => x.id === s.checkWebSiteId)
      const name = site ? `web app “${site.name}”` : "a web app that was deleted"
      return `Checks that ${name} at ${c.path || "/"} ${expect}`
    }
    case "data_source": {
      const dataSource = db.dataSources.find((x) => x.id === s.checkDataSourceId)
      const name = dataSource ? `“${dataSource.name}”` : s.checkDataSourceId ? `a data source ${hidden}` : "a data source that was deleted"
      return `Looks for new or changed items in ${name}${c.query ? ` that contain “${c.query}”` : ""}`
    }
    case "command":
      return `Runs “${s.checkCommand}” in /workspace${s.checkCwd === "." ? "" : `/${s.checkCwd}`}`
    case "none":
      return ""
  }
}

export function triggerText(s: ScheduleSpec): string {
  const act = s.mode === "script" ? "Notifies the admins" : "Starts a run"
  const wait = s.cooldownMin > 0 ? `at most once every ${plural(s.cooldownMin, "minute")} and ` : "at most "
  const pace = `${wait}${plural(s.maxTriggersPerDay, "time")} a day`
  if (s.checkKind === "data_source") return `${act} when new items arrive, ${pace}`
  const when = s.triggerAfterFailures === 1 ? `${act} on the first failed check` : `${act} after ${s.triggerAfterFailures} failed checks in a row`
  const again = s.retriggerPolicy === "on_transition" ? "then not again until the check passes" : "and again while it keeps failing"
  return `${when}, ${again}, ${pace}. A check gives up after ${s.checkTimeoutS} seconds`
}
