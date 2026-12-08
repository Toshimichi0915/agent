import { expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import type { ScheduleCheckRunRow, ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import { engineWorld, serve } from "./engine-helpers.ts"
import { notificationsOf } from "./helpers.ts"

const rowOf = (ctx: Ctx, id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!
const runsOf = (ctx: Ctx, id: string) => ctx.db.all<ScheduleCheckRunRow>("SELECT * FROM schedule_check_runs WHERE schedule_id = ? ORDER BY id", id)

test("the last check of a schedule that ends still records its result and notifies", async () => {
  const { ctx, alice, teamWs } = engineWorld()
  await serve(ctx, (_req, res) => res.writeHead(503, { "content-type": "text/plain" }).end("down"))
  const start = new Date(Date.now() + 120_000)
  start.setUTCSeconds(0, 0)
  const id = createSchedule(ctx, alice, teamWs, {
    name: "once",
    mode: "script",
    prompt: "",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=MINUTELY;COUNT=1",
    dtstart: start.toISOString().slice(0, 19),
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
    checkKind: "http",
    checkConfig: { url: "http://151.101.1.1/health" },
    cooldownMin: 0,
  })

  tickSchedules(ctx, new Date(rowOf(ctx, id).next_fire_at))
  await vi.waitFor(() => expect(ctx.runtime.scheduleChecks.size).toBe(0))

  expect(runsOf(ctx, id).map((run) => run.status)).toEqual(["triggered"])
  expect(notificationsOf(ctx, alice.id).map((n) => n.event_type)).toContain("schedule_check_failed")
})
