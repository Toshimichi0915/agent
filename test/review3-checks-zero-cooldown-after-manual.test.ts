import { afterEach, expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import type { ScheduleCheckRunRow, ScheduleRow } from "../src/daemon/db/rows.ts"
import { operatorCheck } from "../src/daemon/engine/checks.ts"
import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import { engineWorld, serve } from "./engine-helpers.ts"

const rowOf = (ctx: Ctx, id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!
const runsOf = (ctx: Ctx, id: string) => ctx.db.all<ScheduleCheckRunRow>("SELECT * FROM schedule_check_runs WHERE schedule_id = ? ORDER BY id", id)

afterEach(() => vi.useRealTimers())

test("with no wait between actions, a scheduled check acts even right after a full check run by hand", async () => {
  const { ctx, alice, teamWs } = engineWorld()
  await serve(ctx, (_req, res) => res.writeHead(503, { "content-type": "text/plain" }).end("down"))
  vi.useFakeTimers({ toFake: ["Date"] })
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
  const due = new Date(rowOf(ctx, id).next_fire_at)

  vi.setSystemTime(new Date(due.getTime() + 5_000))
  expect((await operatorCheck(ctx, id, false)).status).toBe("triggered")

  vi.setSystemTime(new Date(due.getTime() + 10_000))
  tickSchedules(ctx, new Date())
  await vi.waitFor(() => expect(ctx.runtime.scheduleChecks.size).toBe(0))

  expect(runsOf(ctx, id).map((run) => run.status)).toEqual(["triggered", "triggered"])
})
