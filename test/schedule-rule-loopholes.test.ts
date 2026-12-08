import { expect, test } from "vitest"

import type { ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, firingsAfter, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { world } from "./helpers.ts"

const BASE: ScheduleInput = {
  name: "rule",
  prompt: "Check the build.",
  mode: "plan",
  credentialIds: [],
  mcpServerIds: [],
  rrule: "FREQ=DAILY",
  dtstart: "2030-01-01T00:00:00",
  tzid: "America/New_York",
  maxRuntimeMin: 20,
  enabled: true,
}

test("a rule whose firings come closer than the minimum interval only on a daylight-saving day is refused", () => {
  const { ctx, alice, teamWs } = world()
  const spec = { ...BASE, rrule: "FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,58", dtstart: "2030-03-01T00:00:00" }
  const firings = firingsAfter(spec, new Date("2030-03-09T00:00:00Z"), 12)
  const gaps = firings.slice(1).map((firing, i) => (firing.getTime() - firings[i]!.getTime()) / 60_000)
  expect(Math.min(...gaps)).toBe(2)
  expect(() => createSchedule(ctx, alice, teamWs, spec)).toThrow(/at most once every 5 minutes/)
})

test("a DTSTART hidden in the repeat rule cannot override the schedule's start time and time zone", () => {
  const { ctx, alice, teamWs } = world()
  const spec = { ...BASE, rrule: "DTSTART:20400101T000000Z\nRRULE:FREQ=DAILY", dtstart: "2030-01-05T09:00:00", tzid: "UTC" }
  let id: string
  try {
    id = createSchedule(ctx, alice, teamWs, spec)
  } catch (error) {
    expect((error as Error).message).toMatch(/can't be used|repeat rule/)
    return
  }
  const row = ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!
  expect(row.next_fire_at).toBe("2030-01-05T09:00:00.000Z")
})
