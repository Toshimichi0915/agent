import { expect, test } from "vitest"

import { client } from "./client.ts"
import { engineWorld } from "./engine-helpers.ts"

test("a start time carrying its own UTC offset is not silently re-read in another time zone", async () => {
  const w = engineWorld([], {})
  const res = await client(w.ctx, w.alice)("POST", `/api/workspaces/${w.teamWs}/schedules`, {
    name: "tokyo-morning",
    prompt: "Check the overnight build.",
    mode: "execution",
    rrule: "FREQ=WEEKLY",
    dtstart: "2027-01-05T09:00:00+09:00",
    tzid: "Europe/Berlin",
  })
  // Accepted, the first run would be at 09:00 Berlin (08:00 UTC) instead of 09:00 +09:00 (00:00 UTC).
  if (res.status === 200) {
    const upcoming = w.ctx.db.get<{ next_fire_at: string }>("SELECT next_fire_at FROM schedules")!.next_fire_at
    expect(upcoming).toBe("2027-01-05T00:00:00.000Z")
  } else {
    expect(res.status).toBe(400)
  }
})
