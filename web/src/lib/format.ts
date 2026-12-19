const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

export function relTime(iso: string | null | undefined): string {
  if (!iso) return "never"
  const diff = Date.now() - new Date(iso).getTime()
  const abs = Math.abs(diff)
  const suffix = diff >= 0 ? " ago" : ""
  const prefix = diff < 0 ? "in " : ""
  if (abs < 45_000) return diff >= 0 ? "just now" : "in a moment"
  if (abs < HOUR) return `${prefix}${Math.round(abs / MIN)} min${suffix}`
  if (abs < DAY) return `${prefix}${Math.round(abs / HOUR)} h${suffix}`
  if (abs < 30 * DAY) return `${prefix}${Math.round(abs / DAY)} d${suffix}`
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
}

export function fullTime(iso: string | null | undefined): string {
  if (!iso) return "—"
  return new Date(iso).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

export const calendarDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })

export function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
}

export function dayLabel(iso: string): string {
  const date = new Date(iso)
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / DAY)
  if (days === 0) return "Today"
  if (days === 1) return "Yesterday"
  return date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  })
}

export function shortTime(iso: string): string {
  return dayLabel(iso) === "Today"
    ? clockTime(iso)
    : new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

export function dayBucket(iso: string): string {
  const start = new Date().setHours(0, 0, 0, 0)
  const time = Date.parse(iso)
  return time >= start ? "Today" : time >= start - DAY ? "Yesterday" : time >= start - 7 * DAY ? "Previous 7 days" : "Older"
}

export { truncate } from "@shared/wording"

export function elapsed(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`
}

export function usd(n: number, digits = 2): string {
  return `$${n.toFixed(digits)}`
}

export function mb(n: number): string {
  if (n >= 1024) return `${(n / 1024).toFixed(n % 1024 === 0 ? 0 : 1)} GB`
  return `${Math.round(n)} MB`
}

export function bytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"]
  let unit = 0
  for (; n >= 1024 && unit < units.length - 1; unit++) n /= 1024
  return `${Number(n.toFixed(1))} ${units[unit]}`
}

export function initials(name: string): string {
  return name.slice(0, 2).toUpperCase()
}

export function duration(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`
}

export const listAnd = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`)

export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`
}

export const ACCESS_NOUN: [string, string] = ["credential or connector", "credentials or connectors"]
export const CREDENTIAL_NOUN: [string, string] = ["credential", "credentials"]

export function namesYouSee(names: string[], total: number, none: string, noun: [string, string], why = "you can't see"): string {
  const hidden = total - names.length
  if (!hidden) return names.join(", ") || none
  return names.length ? `${names.join(", ")}, ${hidden} more ${why}` : `${plural(hidden, ...noun)} ${why}`
}

export function resetTime(): string {
  const next = new Date(new Date().setUTCHours(24, 0, 0, 0))
  return next.getTimezoneOffset() === 0 ? "00:00 UTC" : `00:00 UTC (${next.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} your time)`
}

export function isPast(iso: string): boolean {
  return Date.parse(iso) <= Date.now()
}
