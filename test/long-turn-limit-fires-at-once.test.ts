import { expect, test } from "vitest"

import { engineWorld, say, use } from "./engine-helpers.ts"

const OK = { exitCode: 0, signal: null, timedOut: false, output: "done", omittedBytes: 0 }

test("a generous per-turn time limit (more than ~24.8 days) does not stop every turn at once", async () => {
  const slow = () => new Promise<typeof OK>((resolve) => setTimeout(() => resolve(OK), 50))
  const w = engineWorld([use(["Bash", { command: "npm test" }]), say("all green")], { bash: slow })
  w.ctx.config.limits.default_execution_timeout_min = 60 * 24 * 30
  const id = await w.start({ text: "run the tests", entryMode: "direct_execution" })

  const events = await w.events(id)
  expect(events.filter((e) => e.kind === "system_notice").map((e) => e.text)).not.toContainEqual(expect.stringContaining("time limit"))
  expect(events.filter((e) => e.kind === "tool_result").map((e) => e.output)).toEqual(["done\n[exit code 0]"])
  expect(w.row(id)).toMatchObject({ status: "waiting", error: null })
})
