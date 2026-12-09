import { expect, test } from "vitest"

import { markWorkspaceMutated } from "../src/daemon/core/sessions.ts"
import { settled } from "../src/daemon/engine/run.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const isChild = (call: LlmCall) => !!call.cacheKey?.startsWith("hortus:subagent:")

test("a message to the agent doesn't replace the Plan sandbox while a background subagent is still running a command in it", async () => {
  let finish = () => {}
  const tests = new Promise<void>((resolve) => (finish = resolve))
  const child = [use(["Bash", { command: "npm test" }]), say("Tests pass.")]
  const parent = [
    use(["subagent", { tasks: [{ description: "Run tests", prompt: "Run the tests" }], background: true }]),
    say("Started."),
    say("Still running."),
  ]
  const w = engineWorld([], {
    bash: async () => {
      await tests
      return { exitCode: 0, signal: null, timedOut: false, output: "ok", omittedBytes: 0 }
    },
  })
  w.llm.script.push(...Array.from({ length: 20 }, () => (call: LlmCall) => (isChild(call) ? child.shift()! : (parent.shift() ?? say("ok")))))
  const id = await w.start({ text: "run the tests in the background" })
  await expect.poll(() => w.vms[0]?.calls.some((call) => call.method === "bash")).toBe(true)

  markWorkspaceMutated(w.ctx, w.teamWs)
  expect(w.vms[0]!.destroyed).toBe(false)
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "how is it going?" })
  await settled(w.ctx)

  expect(w.vms[0]!.destroyed).toBe(false)
  finish()
  await Promise.all([...w.ctx.runtime.subagents.values()].map((run) => run.done))
  await settled(w.ctx)
})
