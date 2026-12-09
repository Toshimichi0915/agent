import { expect, test } from "vitest"

import { settled } from "../src/daemon/engine/run.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import { client } from "./client.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const isChild = (call: LlmCall) => !!call.cacheKey?.startsWith("hortus:subagent:")
const textOf = (call: LlmCall) =>
  call.messages
    .flatMap((m) => m.content)
    .flatMap((block) => (block.type === "tool_result" ? block.content : [block]))
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")

test("results left undelivered when another member takes over are not handed to the agent later, after the first person takes the session back", async () => {
  let release = () => {}
  const child = new Promise<LlmReply>((resolve) => (release = () => resolve(say("never seen"))))
  const parent = [
    use(["subagent", { tasks: [{ description: "Alice's job", prompt: "Alice's job" }], background: true }]),
    say("Started."),
    say("Hi Bob."),
    say("Hi Alice."),
  ]
  const w = engineWorld([])
  w.llm.script.push(...Array.from({ length: 20 }, () => (call: LlmCall) => (isChild(call) ? child : (parent.shift() ?? say("ok")))))
  const id = await w.start({ text: "go" })
  const [run] = w.ctx.db.all<{ id: string }>("SELECT id FROM subagent_runs")
  await w.api.json("POST", `/api/sessions/${id}/subagents/stop`, { runIds: [run!.id] })
  release()
  await expect.poll(() => w.ctx.runtime.activeSubagents(id)).toBe(0)

  await client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/messages`, { text: "my turn" })
  await settled(w.ctx)
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "back to me" })
  await settled(w.ctx)

  const parentCalls = w.llm.calls.filter((call) => !isChild(call))
  expect(parentCalls).toHaveLength(4)
  expect(textOf(parentCalls[3]!)).not.toContain("<subagent-results>")
  expect(w.ctx.db.get<{ delivered_at: string | null }>("SELECT delivered_at FROM subagent_runs")!.delivered_at).not.toBeNull()
})
