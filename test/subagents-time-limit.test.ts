import { expect, test, vi } from "vitest"

import { settled } from "../src/daemon/engine/run.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const isChild = (call: LlmCall) => !!call.cacheKey?.startsWith("hortus:subagent:")

test("when the agent reaches its time limit, its background subagents stop instead of waking it again later", async () => {
  let releaseChild = () => {}
  const child = new Promise<LlmReply>((resolve) => (releaseChild = () => resolve(say("Found it."))))
  const parentHeld = (call: LlmCall) => new Promise<LlmReply>((_, reject) => call.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
  const parent: (LlmReply | ((call: LlmCall) => Promise<LlmReply>))[] = [
    use(["subagent", { tasks: [{ description: "Search", prompt: "Search the logs" }], background: true }]),
    parentHeld,
    say("woken again"),
  ]
  const w = engineWorld([])
  w.llm.script.push(
    ...Array.from(
      { length: 20 },
      () => (call: LlmCall) => (isChild(call) ? child : ((step) => (typeof step === "function" ? step(call) : step))(parent.shift() ?? say("ok"))),
    ),
  )
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "dig through the logs" })
  await expect.poll(() => w.llm.calls.filter((call) => !isChild(call)).length).toBe(2)

  w.ctx.db.run("UPDATE sessions SET max_runtime_min = 1 WHERE id = ?", id)
  const now = Date.now()
  vi.spyOn(Date, "now").mockReturnValue(now + 2 * 60_000)
  w.ctx.runtime.turns.get(id)!.armTimeLimit!()
  vi.restoreAllMocks()
  await settled(w.ctx)
  expect(w.row(id).status).toBe("waiting")

  expect(w.ctx.db.get<{ status: string }>("SELECT status FROM subagent_runs")!.status).not.toBe("running")
  releaseChild()
})
