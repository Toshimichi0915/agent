import { expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import type { ScheduleCheckRunRow, ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import { world } from "./helpers.ts"

const rowOf = (ctx: Ctx, id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!
const runsOf = (ctx: Ctx, id: string) => ctx.db.all<ScheduleCheckRunRow>("SELECT * FROM schedule_check_runs WHERE schedule_id = ? ORDER BY id", id)

async function tick(ctx: Ctx, id: string): Promise<void> {
  tickSchedules(ctx, new Date(rowOf(ctx, id).next_fire_at))
  await vi.waitFor(() => expect(ctx.runtime.scheduleChecks.size).toBe(0))
}

test("scheduled command checks skipped because the sandbox is busy share one log entry instead of filling the history", async () => {
  const { ctx, alice, teamWs } = world()
  const id = createSchedule(ctx, alice, teamWs, {
    name: "tests",
    mode: "script",
    prompt: "",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=MINUTELY",
    dtstart: "2026-01-01T00:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
    checkKind: "command",
    checkCommand: "npm test",
  })
  ctx.runtime.clearingCache.add(teamWs)
  await tick(ctx, id)
  await tick(ctx, id)
  await tick(ctx, id)
  expect(runsOf(ctx, id).map((run) => [run.status, run.repeat_count])).toEqual([["skipped_vm_busy", 3]])
})
