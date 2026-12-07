import { expect, test } from "vitest"

import { client } from "./client.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("adding budget adds exactly the amount to a budget that isn't a whole number of cents, so the smallest top-up lets the session go on", async () => {
  const w = engineWorld([say("one", { usd: 0.0239 }), say("two")], {})
  expect((await client(w.ctx, w.alice)("PATCH", `/api/workspaces/${w.teamWs}`, { defaultSessionUsd: 0.014 })).status).toBe(200)
  const id = await w.start({ text: "hello" })
  expect(w.row(id)).toMatchObject({ status: "waiting", budget_usd: 0.014, usage_usd: 0.0239 })
  expect((await client(w.ctx, w.alice)("POST", `/api/sessions/${id}/extend`, { budgetUsd: 0.01 })).status).toBe(200)
  expect(w.row(id).budget_usd).toBeCloseTo(0.024, 9)
  expect((await client(w.ctx, w.alice)("POST", `/api/sessions/${id}/messages`, { text: "more" })).status).toBe(200)
})
