import { expect, test } from "vitest"

import { engineWorld, say, use } from "./engine-helpers.ts"

test("a prompt-injection scan is not paid for once the session's budget is used up", async () => {
  const w = engineWorld([use(["browser_snapshot", {}]), say("done")], { browser: () => ({ url: "https://example.com/", text: "page text" }) as never })
  const scripted = w.ctx.llm
  let scans = 0
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") {
      scans++
      return say("CLEAN", { usd: 0.05 })
    }
    return scripted(call)
  }
  w.ctx.db.run("UPDATE workspaces SET default_session_usd = 0.01 WHERE id = ?", w.teamWs)
  const id = await w.start({ text: "look at the page", entryMode: "direct_execution" })

  expect(w.row(id).budget_usd).toBeCloseTo(0.01)
  expect({ scans, overBudgetBy: Math.max(0, w.row(id).usage_usd - w.row(id).budget_usd) }).toEqual({ scans: 0, overBudgetBy: 0 })
})
