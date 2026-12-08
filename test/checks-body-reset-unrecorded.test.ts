import { expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import type { ScheduleCheckRunRow, ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import { engineWorld, serve } from "./engine-helpers.ts"

const rowOf = (ctx: Ctx, id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!
const runsOf = (ctx: Ctx, id: string) => ctx.db.all<ScheduleCheckRunRow>("SELECT * FROM schedule_check_runs WHERE schedule_id = ? ORDER BY id", id)

test("an address check whose server drops the connection in the middle of its answer is logged as a problem", async () => {
  const w = engineWorld()
  const { ctx, alice, teamWs } = w
  await serve(ctx, (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-length": "1000" })
    res.write("partial")
    setTimeout(() => res.socket?.destroy(), 20)
  })
  const id = createSchedule(ctx, alice, teamWs, {
    name: "health",
    mode: "script",
    prompt: "",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=MINUTELY",
    dtstart: "2026-01-01T00:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
    checkKind: "http",
    checkConfig: { url: "http://151.101.1.1/health" },
    cooldownMin: 0,
  })
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})

  tickSchedules(ctx, new Date(rowOf(ctx, id).next_fire_at))
  await vi.waitFor(() => expect(ctx.runtime.scheduleChecks.size).toBe(0))

  expect(errors).not.toHaveBeenCalled()
  expect(runsOf(ctx, id)).toHaveLength(1)
  expect(rowOf(ctx, id).consecutive_failures + rowOf(ctx, id).consecutive_check_errors).toBe(1)
})
