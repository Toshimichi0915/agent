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
  await vi.waitFor(() => expect(ctx.runtime.scheduleChecks.size).toBe(0))
}

test("a check that ran and found a problem keeps its own log entry even when hortus was paused while it ran", async () => {
  const w = engineWorld()
  const { ctx, alice, teamWs } = w
  await serve(ctx, (_req, res) => {
    writeFileSync(ctx.paths.paused, "")
    res.writeHead(503, { "content-type": "text/plain" }).end("database is down")
  })
  const id = createSchedule(ctx, alice, teamWs, {
    name: "health",
    mode: "plan",
    prompt: "Find out why the API fails.",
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

  writeFileSync(ctx.paths.paused, "")
  await tick(ctx, id)
  rmSync(ctx.paths.paused)
  await tick(ctx, id)

  const runs = runsOf(ctx, id)
  expect(runs.map((run) => [run.status, run.exit_code, run.repeat_count])).toEqual([
    ["suppressed_paused", null, 1],
    ["suppressed_paused", 503, 1],
  ])
  expect(runs[1]!.output).toContain("database is down")
})
