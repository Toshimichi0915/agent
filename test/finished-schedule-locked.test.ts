import { expect, test } from "vitest"

import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import { client } from "./client.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("a schedule whose COUNT is used up can still be renamed or kept disabled", async () => {
  const w = engineWorld([say("done")], {})
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  const body = {
    name: "once",
    prompt: "Do it once.",
    mode: "execution" as const,
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY;COUNT=1",
    dtstart: `${tomorrow}T03:00:00`,
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
  }
  const id = createSchedule(w.ctx, w.alice, w.teamWs, body)
  tickSchedules(w.ctx, new Date(Date.now() + 3 * 86_400_000))
  await w.idle()
  expect(w.ctx.db.get<{ enabled: number }>("SELECT enabled FROM schedules WHERE id = ?", id)!.enabled).toBe(0)
  // the same state, seen a few days later: its only firing is in the past
  body.dtstart = "2026-01-01T03:00:00"
  w.ctx.db.run("UPDATE schedules SET dtstart = ? WHERE id = ?", body.dtstart, id)

  const res = await client(w.ctx, w.alice)("PUT", `/api/workspaces/${w.teamWs}/schedules/${id}`, { ...body, name: "once (done)", enabled: false })
  expect(res.status).toBe(200)
})
