import { RRuleTemporal } from "rrule-temporal"
import { toText } from "rrule-temporal/totext"
import { Temporal } from "temporal-polyfill"

export type RuleSpec = { rrule: string; dtstart: string; tzid: string }
export type Repeat = {
  preset: "minutes" | "hourly" | "daily" | "weekly" | "monthly" | "custom"
  interval: string
  time: string
  hour: string
  minute: string
  days: string[]
  monthDay: string
  raw: string
}

export const WEEKDAYS = [
  ["MO", "Mon", "Monday"],
  ["TU", "Tue", "Tuesday"],
  ["WE", "Wed", "Wednesday"],
  ["TH", "Thu", "Thursday"],
  ["FR", "Fri", "Friday"],
  ["SA", "Sat", "Saturday"],
  ["SU", "Sun", "Sunday"],
] as const

export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
export const timeZones = (current: string) => [...new Set([current, "UTC", ...Intl.supportedValuesOf("timeZone")])]

function build(spec: RuleSpec): RRuleTemporal | null {
  try {
    return new RRuleTemporal({
      rruleString: spec.rrule.trim().replace(/^RRULE:/i, ""),
      dtstart: Temporal.PlainDateTime.from(spec.dtstart).toZonedDateTime(spec.tzid),
    })
  } catch {
    return null
  }
}

export const ruleReadable = (spec: RuleSpec) => !!build(spec)

export function describeRule(spec: RuleSpec): string {
  const rule = build({ ...spec, tzid: "UTC" })
  if (!rule || !ruleReadable(spec)) return "This repeat rule can't be read"
  const text = toText(rule).replaceAll(" UTC", "")
  return `${text.charAt(0).toUpperCase()}${text.slice(1)} (${spec.tzid.replaceAll("_", " ")})`
}

export const NO_RUNS = "No runs left: the repeat rule has ended"

export function nextRuns(spec: RuleSpec, count: number): string[] {
  const rule = build(spec)
  const runs: string[] = []
  try {
    for (let cursor = new Date(); rule && runs.length < count;) {
      const next = rule.next(cursor)
      if (!next) break
      cursor = new Date(next.epochMilliseconds)
      runs.push(cursor.toISOString())
    }
  } catch {
    return runs
  }
  return runs
}

export const ruleEnded = (spec: RuleSpec) => ruleReadable(spec) && !nextRuns(spec, 1).length

export function runTime(iso: string, tzid: string): string {
  const options = { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } as const
  try {
    return new Date(iso).toLocaleString(undefined, { ...options, timeZone: tzid })
  } catch {
    return new Date(iso).toLocaleString(undefined, options)
  }
}

export const whole = (value: string, min: number, max: number) => /^\d+$/.test(value.trim()) && Number(value) >= min && Number(value) <= max

export function repeatProblem(f: Repeat): string | null {
  if (f.preset === "custom") return f.raw.trim() ? null : "Type a repeat rule."
  if (f.preset === "minutes" && !whole(f.interval, 1, 59)) return "“Every (minutes)” must be a whole number from 1 to 59."
  if (f.preset === "hourly" && !whole(f.interval, 1, 23)) return "“Every (hours)” must be a whole number from 1 to 23."
  if (f.preset === "hourly" && !whole(f.minute, 0, 59)) return "“At minute” must be a whole number from 0 to 59."
  if (f.preset === "daily" && !whole(f.interval, 1, 365)) return "“Every (days)” must be a whole number from 1 to 365."
  if (f.preset === "monthly" && !whole(f.monthDay, 1, 28)) return "“Day of the month” must be a whole number from 1 to 28."
  if (f.preset === "weekly" && !f.days.length) return "Pick at least one day."
  if (f.preset !== "hourly" && f.preset !== "minutes" && !/^\d\d:\d\d/.test(f.time)) return "Fill in the time."
  return null
}

export const startTime = (f: Repeat, kept = "00:00") =>
  f.preset === "minutes" ? kept : f.preset === "hourly" ? `${f.hour}:${String(Number(f.minute) || 0).padStart(2, "0")}` : f.time.slice(0, 5)

export function startText(dtstart: string): string {
  const date = new Date(dtstart)
  return Number.isNaN(date.getTime()) ? dtstart : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

export function ruleFromRepeat(f: Repeat): string {
  const [h, m] = f.time.split(":").map((x) => Number(x) || 0)
  const at = `BYHOUR=${h};BYMINUTE=${m}`
  const every = Number(f.interval) > 1 ? `INTERVAL=${Number(f.interval)};` : ""
  if (f.preset === "minutes") return `FREQ=MINUTELY${every && `;${every.slice(0, -1)}`}`
  if (f.preset === "hourly") return `FREQ=HOURLY;${every}BYMINUTE=${Number(f.minute) || 0}`
  if (f.preset === "daily") return `FREQ=DAILY;${every}${at}`
  if (f.preset === "weekly") return `FREQ=WEEKLY;BYDAY=${f.days.join(",")};${at}`
  if (f.preset === "monthly") return `FREQ=MONTHLY;BYMONTHDAY=${Number(f.monthDay) || 1};${at}`
  return f.raw.trim().replace(/^RRULE:/i, "")
}

export function repeatFromRule(rrule: string, start = "09:00"): Repeat {
  const base: Repeat = { preset: "custom", interval: "1", time: start, hour: start.slice(0, 2), minute: "0", days: ["MO"], monthDay: "1", raw: rrule }
  const parts = Object.fromEntries(
    rrule
      .replace(/^RRULE:/i, "")
      .split(";")
      .filter(Boolean)
      .map((part) => part.split("=")),
  ) as Record<string, string | undefined>
  const digits = (v: string | undefined) => v === undefined || /^\d+$/.test(v)
  if (Object.keys(parts).some((k) => !["FREQ", "INTERVAL", "BYHOUR", "BYMINUTE", "BYDAY", "BYMONTHDAY"].includes(k))) return base
  if (![parts.INTERVAL, parts.BYHOUR, parts.BYMINUTE, parts.BYMONTHDAY].every(digits)) return base
  const pad = (v: string | undefined) => String(Number(v ?? 0)).padStart(2, "0")
  const time = `${pad(parts.BYHOUR)}:${pad(parts.BYMINUTE ?? start.slice(3, 5))}`
  const interval = String(Number(parts.INTERVAL ?? 1))
  if (parts.FREQ === "MINUTELY" && !parts.BYHOUR && !parts.BYMINUTE && !parts.BYDAY && !parts.BYMONTHDAY && Number(interval) <= 59)
    return { ...base, preset: "minutes", interval }
  if (parts.FREQ === "HOURLY" && parts.BYMINUTE && !parts.BYHOUR && !parts.BYDAY && !parts.BYMONTHDAY)
    return { ...base, preset: "hourly", interval, minute: String(Number(parts.BYMINUTE)) }
  if (parts.FREQ === "DAILY" && parts.BYHOUR && !parts.BYDAY && !parts.BYMONTHDAY) return { ...base, preset: "daily", interval, time }
  if (
    parts.FREQ === "WEEKLY" &&
    parts.BYHOUR &&
    parts.BYDAY &&
    !parts.BYMONTHDAY &&
    interval === "1" &&
    parts.BYDAY.split(",").every((d) => WEEKDAYS.some(([id]) => id === d))
  ) {
    return { ...base, preset: "weekly", days: parts.BYDAY.split(","), time }
  }
  if (
    parts.FREQ === "MONTHLY" &&
    parts.BYHOUR &&
    parts.BYMONTHDAY &&
    !parts.BYDAY &&
    interval === "1" &&
    Number(parts.BYMONTHDAY) >= 1 &&
    Number(parts.BYMONTHDAY) <= 28
  )
    return { ...base, preset: "monthly", monthDay: String(Number(parts.BYMONTHDAY)), time }
  return base
}
