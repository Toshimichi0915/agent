import { expect, test } from "vitest"

import { engineWorld, say, use } from "./engine-helpers.ts"

test("the prompt-injection scan of an agent's rollback reason is charged to the session", async () => {
  const w = engineWorld([use(["request_plan_rollback", { reason: "The plan is wrong." }]), say("back in plan")], {})
  const scripted = w.ctx.llm
  w.ctx.llm = async (call) => (call.role === "pi_detector" ? say("CLEAN", { usd: 0.3 }) : scripted(call))
  const id = await w.start({ text: "do it", entryMode: "direct_execution" })
  expect(w.pending(id)).toMatchObject({ kind: "rollback_to_plan" })
  const before = w.row(id).usage_usd

  await w.decide(id, { decision: "approve" })
  expect(w.row(id).mode).toBe("plan")
  // 0.3 for the scan + 0.01 for the agent's reply after the rollback
  expect(w.row(id).usage_usd - before).toBeCloseTo(0.31)
})
