import { expect, test } from "vitest"

import { createSchedule, tickSchedules, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { engineWorld, say } from "./engine-helpers.ts"

// A rule whose next run lies after the year 9999 is stored as "+0XXXXX-…". The scheduler compares ISO strings,
// and "+" sorts before "2", so the schedule counts as due on every tick and runs back to back.
const FAR: ScheduleInput = {
  name: "far",
  prompt: "Check the build.",
  mode: "plan",
  credentialIds: [],
  mcpServerIds: [],
  rrule: "FREQ=WEEKLY;INTERVAL=1000000",
  dtstart: "2026-01-01T00:00:00",
  tzid: "UTC",
  maxRuntimeMin: 20,
  enabled: true,
}

test("a rule whose next run lies after the year 9999 counts as never running again", () => {
  const w = engineWorld([])
  expect(() => createSchedule(w.ctx, w.alice, w.teamWs, FAR)).toThrow(/never run again/)
})

test("a schedule that would next run after the year 9999 is switched off after its last run instead of running on every tick", async () => {
  const w = engineWorld([say("one"), say("two"), say("three")])
  const soon = new Date(Date.now() + 60_000).toISOString().slice(0, 19)
  const id = createSchedule(w.ctx, w.alice, w.teamWs, { ...FAR, dtstart: soon })
  const start = Date.now() + 61_000
  for (let i = 0; i < 3; i++) {
    tickSchedules(w.ctx, new Date(start + i * 20_000))
    await w.idle()
  }
  expect(w.ctx.db.all("SELECT id FROM sessions WHERE schedule_id = ?", id)).toHaveLength(1)
  expect(w.ctx.db.get<{ enabled: number }>("SELECT enabled FROM schedules WHERE id = ?", id)!.enabled).toBe(0)
})
