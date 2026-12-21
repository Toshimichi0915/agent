import { EVENT_TYPES } from "@shared/model"
import { EVENT_LABELS as EVENT_LABEL } from "@shared/wording"
import type { EventType, Snapshot } from "./types"

export { EVENT_LABEL, EVENT_TYPES }

const RELAY_EVENTS: EventType[] = ["relay_problem", "web_site_relay_problem", "web_site_purge_failed", "web_address_problem"]

export const visibleEvents = (db: Snapshot): readonly EventType[] =>
  db.webHosting.relay || db.admin?.relay ? EVENT_TYPES : EVENT_TYPES.filter((e) => !RELAY_EVENTS.includes(e))

export const ALL_EVENTS: string[] = ["*"]
export const ACTIONABLE_EVENTS: string[] = EVENT_TYPES.filter((e) => e !== "turn_completed")

export function eventPreset(events: readonly string[]): "actionable" | "all" | "custom" {
  if (events.includes("*")) return "all"
  return events.length === ACTIONABLE_EVENTS.length && ACTIONABLE_EVENTS.every((e) => events.includes(e)) ? "actionable" : "custom"
}

export function summarizeEvents(events: string[], db: Snapshot): string {
  const preset = eventPreset(events)
  if (preset !== "custom") return preset === "all" ? "All events" : "Actionable events"
  const chosen = EVENT_TYPES.filter((e) => events.includes(e))
  const visible = visibleEvents(db).filter((e) => chosen.includes(e))
  const shown = visible.length ? visible : chosen
  if (!shown.length) return "No events"
  return shown.length <= 2 ? shown.map((e) => EVENT_LABEL[e]).join(", ") : `${shown.length} events`
}
