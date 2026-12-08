import { expect, test, vi } from "vitest"

import type { ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import { world } from "./helpers.ts"

test("an hourly schedule with COUNT=15000 keeps running after its 10000th firing instead of silently stalling", () => {
  const { ctx, alice, teamWs } = world()
  const start = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000)
  const dtstart = start.toISOString().slice(0, 19)
  const input = {
    name: "hourly",
    prompt: "Check the queue.",
    mode: "plan" as const,
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=HOURLY;COUNT=15000",
    dtstart,
    tzid: "UTC",
    maxRuntimeMin: 20,
    enabled: true,
  }
  expect(() => createSchedule(ctx, alice, teamWs, input)).toThrow(/count up to 1000 runs/)
  const id = createSchedule(ctx, alice, teamWs, { ...input, rrule: "FREQ=HOURLY;COUNT=1000" })
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})

  const later = new Date(start.getTime() + 990 * 3_600_000 + 60_000)
  tickSchedules(ctx, later)
  errors.mockRestore()

  const row = ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!
  const runs = ctx.db.all("SELECT id FROM sessions WHERE schedule_id = ?", id)
  expect({ runs: runs.length, nextAfterTick: row.next_fire_at > later.toISOString() }).toEqual({ runs: 1, nextAfterTick: true })
})
