import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

// Short, valid rules whose BY* lists multiply into millions of candidates inside ONE library call.
// The 100 ms budget in firingsAfter is only checked between calls, so a single next() runs for seconds.
const list = (n: number, from = 0) => Array.from({ length: n }, (_, i) => i + from).join(",")
const DENSE_WEEKS = `FREQ=YEARLY;BYWEEKNO=${list(53, 1)};BYDAY=MO,TU,WE,TH,FR,SA,SU;BYHOUR=${list(24)};BYMINUTE=${list(60)};BYSECOND=${list(60)}`
const EVERY_MINUTE = `FREQ=YEARLY;BYMONTH=${list(12, 1)};BYMONTHDAY=${list(31, 1)};BYHOUR=${list(24)};BYMINUTE=${list(60)}`
const body = (rrule: string) => ({
  name: "dense",
  prompt: "Check the build.",
  mode: "plan",
  credentialIds: [],
  mcpServerIds: [],
  rrule,
  dtstart: "2026-01-01T00:00:00",
  tzid: "UTC",
})

async function lagWhile(work: () => Promise<unknown>): Promise<number> {
  let worst = 0
  let last = performance.now()
  const probe = setInterval(() => {
    const now = performance.now()
    worst = Math.max(worst, now - last)
    last = now
  }, 10)
  await work()
  clearInterval(probe)
  return Math.max(worst, performance.now() - last)
}

test("any user saving a short dense repeat rule in their own workspace does not block the daemon for seconds", async () => {
  const { ctx, bob } = world()
  const { id: own } = await client(ctx, bob).json<{ id: string }>("POST", "/api/workspaces", { name: "bob-own", ownerKind: "user", ownerId: bob.id })
  expect(DENSE_WEEKS.length).toBeLessThan(1000)
  const lag = await lagWhile(() => client(ctx, bob)("POST", `/api/workspaces/${own}/schedules`, body(DENSE_WEEKS)))
  expect(lag).toBeLessThan(1000)
}, 120_000)

test("a per-minute rule does not slip past the save-time check", async () => {
  const { ctx, bob } = world()
  const { id: own } = await client(ctx, bob).json<{ id: string }>("POST", "/api/workspaces", { name: "bob-own", ownerKind: "user", ownerId: bob.id })
  const saved = (await client(ctx, bob)("POST", `/api/workspaces/${own}/schedules`, body(EVERY_MINUTE))).status
  expect(saved).toBe(400)
}, 120_000)
