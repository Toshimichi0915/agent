import { expect, test } from "vitest"

import { spentToday } from "../src/daemon/core/usage.ts"
import { interruptSession } from "../src/daemon/engine/actions.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const OK = { exitCode: 0, signal: null, timedOut: false, output: "done", omittedBytes: 0 }

test("a classifier stage that already answered is charged even when the turn is interrupted during the next stage", async () => {
  const w = engineWorld([use(["Bash", { command: "deploy" }])], { bash: () => OK })
  w.ctx.db.run("UPDATE workspaces SET always_enable_safety_checks = 1 WHERE id = ?", w.teamWs)
  const scripted = w.ctx.llm
  let id = ""
  w.ctx.llm = async (call) => {
    if (call.role === "classifier_stage1") return say("yes", { usd: 0.25, tokensIn: 5, tokensOut: 1 })
    if (call.role === "classifier_stage2") {
      setImmediate(() => interruptSession(w.ctx, w.alice, id))
      return new Promise((_resolve, reject) => call.signal!.addEventListener("abort", () => reject(new Error("aborted"))))
    }
    return scripted(call)
  }
  ;({ id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "deploy", entryMode: "direct_execution" }))
  await w.idle()

  expect(w.row(id).status).toBe("waiting")
  // agent reply 0.01 + stage 1 0.25 actually spent with the provider
  expect(w.row(id).usage_usd).toBeCloseTo(0.26)
  expect(spentToday(w.ctx, `workspace:${w.teamWs}`)).toBeCloseTo(0.26)
})
