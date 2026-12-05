import { expect, test } from "vitest"

import { client } from "./client.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"
import { world } from "./helpers.ts"

// Valid, sparse rule: the 53rd ISO week's Monday when it falls on the 28th, at midnight.
// It matches about once every eight years, so the save-time look-ahead of 2000 runs walks ~16,000 years.
const SPARSE = "FREQ=HOURLY;BYWEEKNO=53;BYDAY=MO;BYMONTHDAY=28;BYHOUR=0"
const BODY = {
  name: "sparse",
  prompt: "Check the build.",
  mode: "plan",
  credentialIds: [],
  mcpServerIds: [],
  rrule: SPARSE,
  dtstart: "2026-01-01T00:00:00",
  tzid: "UTC",
}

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

test("an ordinary user saving a sparse but valid repeat rule in their own workspace does not block the daemon's event loop for seconds", async () => {
  const { ctx, bob } = world()
  const { id: own } = await client(ctx, bob).json<{ id: string }>("POST", "/api/workspaces", { name: "bob-own", ownerKind: "user", ownerId: bob.id })
  let status = 0
  const lag = await lagWhile(async () => {
    status = (await client(ctx, bob)("POST", `/api/workspaces/${own}/schedules`, BODY)).status
  })
  expect(status).toBe(200)
  expect(lag).toBeLessThan(2000)
}, 120_000)

test("an agent's request_schedule with such a rule does not freeze every other session and request", async () => {
  const w = engineWorld([
    use(["request_schedule", { name: "sparse", prompt: "Check the build.", mode: "plan", rrule: SPARSE, dtstart: "2026-01-01T00:00:00", tzid: "UTC" }]),
    say("waiting"),
  ])
  const lag = await lagWhile(() => w.start({ text: "set up a recurring check" }))
  expect(lag).toBeLessThan(2000)
}, 120_000)
