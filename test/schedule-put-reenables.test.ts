import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("renaming a disabled schedule without repeating every field does not switch it back on or reset its time limit", async () => {
  const { ctx, alice, teamWs } = world()
  const api = client(ctx, alice)
  const body = {
    name: "nightly",
    prompt: "Summarise.",
    mode: "plan",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY",
    dtstart: "2030-01-01T03:00:00",
    tzid: "UTC",
  }
  const { id } = await api.json<{ id: string }>("POST", `/api/workspaces/${teamWs}/schedules`, { ...body, maxRuntimeMin: 90, enabled: false })
  const res = await api("PUT", `/api/workspaces/${teamWs}/schedules/${id}`, { ...body, name: "nightly summary" })
  const row = ctx.db.get<{ enabled: number; max_runtime_min: number }>("SELECT enabled, max_runtime_min FROM schedules WHERE id = ?", id)!
  if (res.status === 200) expect(row).toEqual({ enabled: 0, max_runtime_min: 90 })
  else expect(res.status).toBe(400)
})
