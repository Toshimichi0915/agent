import { rmSync, writeFileSync } from "node:fs"
import { expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import type { ScheduleCheckRunRow, ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import { engineWorld, serve } from "./engine-helpers.ts"

const rowOf = (ctx: Ctx, id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!
const runsOf = (ctx: Ctx, id: string) => ctx.db.all<ScheduleCheckRunRow>("SELECT * FROM schedule_check_runs WHERE schedule_id = ? ORDER BY id", id)

async function tick(ctx: Ctx, id: string): Promise<void> {
  tickSchedules(ctx, new Date(rowOf(ctx, id).next_fire_at))
  await vi.waitFor(() => expect(ctx.runtime.scheduleChecks.size).toBe(0), { timeout: 15_000 })
}

test("a check that timed out keeps its own log entry when the next check is held back for the same reason without running", async () => {
  const { ctx, alice, teamWs } = engineWorld()
  await serve(ctx, () => writeFileSync(ctx.paths.paused, ""))
  const id = createSchedule(ctx, alice, teamWs, {
    name: "health",
    mode: "plan",
    prompt: "Find out why the API hangs.",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=MINUTELY",
    dtstart: "2026-01-01T00:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
    checkKind: "http",
    checkConfig: { url: "http://151.101.1.1/health" },
    checkTimeoutS: 5,
    cooldownMin: 0,
  })

  await tick(ctx, id)
  await tick(ctx, id)
  rmSync(ctx.paths.paused)

  const runs = runsOf(ctx, id)
  expect(runs.map((run) => [run.status, run.repeat_count])).toEqual([
    ["suppressed_paused", 1],
    ["suppressed_paused", 1],
  ])
  expect(runs[0]!.duration_ms).toBeGreaterThan(0)
}, 30_000)
