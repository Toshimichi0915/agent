import { expect, test } from "vitest"

import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("a running Execution session whose VM dies is given a new VM even when another session is queued for a slot", async () => {
  let vmGone: () => void = () => {}
  const died = new Promise<void>((resolve) => (vmGone = resolve))
  let bashCalls = 0
  const w = engineWorld([], {
    bash: async () => {
      bashCalls++
      if (bashCalls === 1) {
        await died
        throw new Error("the VM is gone")
      }
      return { exitCode: 0, signal: null, timedOut: false, output: "built", omittedBytes: 0 }
    },
  })
  w.ctx.config.vm.max_concurrent = 1

  let releaseOther: (reply: LlmReply) => void = () => {}
  const other = new Promise<LlmReply>((resolve) => (releaseOther = resolve))
  const first: (LlmReply | (() => Promise<LlmReply>))[] = [
    use(["Bash", { command: "make" }]),
    async () => (await delay(50), use(["Bash", { command: "make" }])),
    say("Built."),
  ]
  w.ctx.llm = async (call: LlmCall) => {
    if (call.role !== "agent") return say("CLEAN", { usd: 0 })
    if (JSON.stringify(call.messages).includes("other session")) return other
    const next = first.shift()!
    return typeof next === "function" ? next() : next
  }

  // Session A runs a build in its Execution VM.
  const { id: a } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "build it", entryMode: "direct_execution" })
  await expect.poll(() => bashCalls).toBe(1)

  // Session B is started meanwhile and waits for the only slot.
  const { id: b } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "other session" })
  await expect.poll(() => w.ctx.runtime.queueReasons.get(b)).toBe("waiting for VM slot")

  // A's VM dies in the middle of the build (e.g. the guest was OOM-killed).
  w.vms[0]!.exit()
  vmGone()
  await expect.poll(() => w.row(a).status, { timeout: 3000 }).toBe("waiting")

  const results = (await w.events(a)).filter((e) => e.kind === "tool_result").map((e) => e.output)
  releaseOther(say("B done"))
  await expect.poll(() => w.row(b).status, { timeout: 3000 }).toBe("waiting")
  await w.idle()

  // DECISIONS.md: "A VM that dies or is evicted mid-run is replaced on the next guest call."
  // Instead the queued session takes the freed slot and every later guest call of the running session fails.
  expect(results).toEqual(["the VM is gone", "built\n[exit code 0]"])
})
