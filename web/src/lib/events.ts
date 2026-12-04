import { EVENT_TYPES } from "@shared/model"
import type { EventType } from "./types"

export { EVENT_TYPES }

export const EVENT_LABEL: Record<EventType, string> = {
  turn_completed: "Turn completed",
  plan_approval_needed: "Plan approval needed",
  credential_approval_needed: "Credential approval needed",
  mcp_approval_needed: "Connector approval needed",
  rollback_approval_needed: "Rollback approval needed",
  schedule_approval_needed: "Schedule approval needed",
  web_site_approval_needed: "Web app approval needed",
  classifier_halted: "Safety check paused the session",
  workspace_config_invalid: "Workspace needs attention",
  resource_revoked: "Connector access revoked",
  credential_revoked: "Credential access revoked",
  session_completed: "Scheduled run completed",
  session_failed: "Session failed",
  budget_or_timeout_reached: "Budget or time limit reached",
  quota_exceeded: "Disk quota exceeded",
  web_site_crashed: "Web app keeps crashing",
  web_vm_stopped: "Web apps stopped",
}

export const ALL_EVENTS: string[] = ["*"]
export const ACTIONABLE_EVENTS: string[] = EVENT_TYPES.filter((e) => e !== "turn_completed")

export function eventPreset(events: readonly string[]): "actionable" | "all" | "custom" {
  if (events.includes("*")) return "all"
  return events.length === ACTIONABLE_EVENTS.length && ACTIONABLE_EVENTS.every((e) => events.includes(e)) ? "actionable" : "custom"
}

export function summarizeEvents(events: string[]): string {
  const preset = eventPreset(events)
  if (preset !== "custom") return preset === "all" ? "All events" : "Actionable events"
  return events.length <= 2 ? events.map((e) => EVENT_LABEL[e as EventType] ?? e).join(", ") : `${events.length} events`
}
