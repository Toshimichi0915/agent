import { writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import { engineWorld, PLAN, say, use } from "./engine-helpers.ts"

const OK = { exitCode: 0, signal: null, timedOut: false, output: "done", omittedBytes: 0 }

test("once a System Admin pauses hortus, the safety classifier makes no further model calls", async () => {
  const w = engineWorld([], { bash: () => OK })
  w.llm.script.push(() => {
    writeFileSync(w.ctx.paths.paused, "")
    return use(["Bash", { command: "one" }], ["Bash", { command: "two" }], ["Bash", { command: "three" }])
  })
  w.ctx.db.run("UPDATE workspaces SET always_enable_safety_checks = 1 WHERE id = ?", w.teamWs)
  w.llm.classifier = ["no"]
  await w.start({ text: "run things", entryMode: "direct_execution" })
  expect(w.llm.safety.map((call) => call.role)).toEqual([])
})

test("once a System Admin pauses hortus, a submitted plan is not sent to the model for review", async () => {
  const w = engineWorld([], {})
  w.llm.script.push(() => {
    writeFileSync(w.ctx.paths.paused, "")
    return use(["submit_plan", { markdown: PLAN }])
  })
  await w.start({ text: "fix the bug" })
  expect(w.llm.safety.map((call) => call.role)).toEqual([])
})

test("a session over its budget does not keep paying for classifier calls", async () => {
  const calls = Array.from({ length: 10 }, (_, i): [string, object] => ["Bash", { command: `step ${i}` }])
  const w = engineWorld([use(...calls), say("done")], { bash: () => OK })
  w.ctx.db.run("UPDATE workspaces SET always_enable_safety_checks = 1 WHERE id = ?", w.teamWs)
  w.llm.classifier = ["no"]
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "go", entryMode: "direct_execution" })
  w.ctx.db.run("UPDATE sessions SET budget_usd = 0.012 WHERE id = ?", id)
  await w.idle()
  // the agent reply costs 0.01; each classifier call 0.001. The budget allows at most two classifier calls.
  expect(w.row(id).usage_usd).toBeLessThanOrEqual(0.012 + 1e-9)
})
