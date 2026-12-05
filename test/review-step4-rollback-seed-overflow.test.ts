import { expect, test } from "vitest"

import type { LlmCall } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { engineWorld, say } from "./engine-helpers.ts"

const WINDOW = 10_000
const estimate = (call: LlmCall) => Math.ceil(JSON.stringify({ system: call.system, messages: call.messages, tools: call.tools }).length / 4)

test("after a rollback, earlier long messages replayed as the Plan seed can't leave the session permanently over the context window", async () => {
  const w = engineWorld([])
  modelsFor(w.ctx, null).agent = { provider: "test", model: "test-model", context_tokens: WINDOW, usd_per_mtok: { input: 0, output: 0 } }
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") return say("CLEAN", { usd: 0 })
    if (call.role !== "agent") return say("no", { usd: 0 })
    if (estimate(call) > WINDOW) throw new Error(`400 prompt is too long: ${estimate(call)} tokens > ${WINDOW} maximum`)
    const last = call.messages.at(-1)!
    const compacting =
      Array.isArray(last.content) && last.content.some((block) => block.type === "text" && block.text.includes("Your context is being compacted"))
    return { ...say(compacting ? "Summary of the earlier work." : "Done."), tokensIn: estimate(call) }
  }

  const page = "lorem ipsum dolor sit amet ".repeat(800)
  const id = await w.start({ text: `first part: ${page}` })
  await w.api.json("POST", `/api/sessions/${id}/enter-execution`, { text: `second part: ${page}`, credentialIds: [], mcpServerIds: [] })
  await w.idle()
  await w.send(id, `third part: ${page}`)
  await w.api.json("POST", `/api/sessions/${id}/rollback`)
  await w.idle()
  expect(w.row(id).mode).toBe("plan")

  await w.send(id, "short question")
  await w.send(id, "another short question")
  const events = await w.events(id)
  const failures = events.filter((event) => event.kind === "system_notice" && String(event.text).startsWith("The model request failed"))
  expect(failures.map((event) => event.text)).toEqual([])
  expect(events.at(-1)).toMatchObject({ kind: "assistant_msg", text: "Done." })
})
