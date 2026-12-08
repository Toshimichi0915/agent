import { expect, test } from "vitest"

import type { ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import { world } from "./helpers.ts"

test("a schedule that repeats exactly at the minimum interval is not skipped because the scheduler ticks at a different phase after a restart", () => {
  const { ctx, alice, teamWs } = world()
  ctx.runtime.dispatch = () => {}
  const id = createSchedule(ctx, alice, teamWs, {
    name: "every five",
    prompt: "Poll the queue.",
    mode: "plan",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=MINUTELY;INTERVAL=5",
    dtstart: "2026-01-01T00:00:00",
    tzid: "UTC",
    maxRuntimeMin: 4,
    enabled: true,
  })
  const row = () => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!
  const sessions = () => ctx.db.all<{ id: string }>("SELECT id FROM sessions WHERE schedule_id = ?", id).length

  const first = Date.parse(row().next_fire_at)
  tickSchedules(ctx, new Date(first + 19_000))
  expect(sessions()).toBe(1)
  ctx.db.run("UPDATE sessions SET status = 'done'")

  const second = Date.parse(row().next_fire_at)
  expect(second - first).toBe(5 * 60_000)
  tickSchedules(ctx, new Date(second + 3_000))
  expect(row().last_skip_reason).toBeNull()
  expect(sessions()).toBe(2)
})
