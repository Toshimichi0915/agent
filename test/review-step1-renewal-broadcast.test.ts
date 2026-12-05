import { setImmediate as tick } from "node:timers/promises"
import { expect, test } from "vitest"

import type { Stream } from "../src/daemon/runtime.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("merely renewing one member's idle Console session does not tell every other open Console to refetch its snapshot", async () => {
  const { ctx, alice, bob } = world()
  const alices = client(ctx, alice)
  ctx.db.run("UPDATE console_sessions SET last_seen = ?", new Date(Date.now() - 5 * 60_000).toISOString())
  const received: string[] = []
  const bobStream: Stream = { userId: bob.id, sessionHash: "bob", send: (event) => received.push(event), close: () => {} }
  ctx.runtime.streams.add(bobStream)
  await tick()
  received.length = 0

  const res = await alices("GET", "/api/snapshot")
  expect(res.status).toBe(200)
  expect(res.headers.get("set-cookie")).toBeTruthy()
  await tick()

  expect(received).toEqual([])
})
