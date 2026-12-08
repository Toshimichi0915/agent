import { expect, test } from "vitest"

import type { LlmCall } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { status } from "./client.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const WINDOW = 20_000
const estimate = (call: LlmCall) => Math.ceil(JSON.stringify({ system: call.system, messages: call.messages, tools: call.tools }).length / 4)

test("one turn of large tool results that overflows the context window does not leave the session permanently unusable", async () => {
  const page = "lorem ipsum dolor sit amet ".repeat(2300)
  const w = engineWorld(
    [
      use(["Read", { path: "a.txt" }], ["Read", { path: "b.txt" }], ["Read", { path: "c.txt" }]),
      say("Summary of the earlier work."),
      say("Continuing."),
      say("Continuing."),
    ],
    {
      read: () => ({ content: page, totalLines: 1, uploads: [] }),
    },
  )
  modelsFor(w.ctx, null).agent = { provider: "test", model: "test-model", context_tokens: WINDOW, usd_per_mtok: { input: 0, output: 0 } }
  const scripted = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (call.role === "agent" && estimate(call) > WINDOW) throw new Error(`400 prompt is too long: ${estimate(call)} tokens > ${WINDOW} maximum`)
    const reply = await scripted(call)
    return call.role === "agent" ? { ...reply, tokensIn: estimate(call) } : reply
  }

  const id = await w.start({ text: "read the three files" })
  expect((await w.events(id)).map((event) => event.kind)).toContain("context_compaction")

  await w.send(id, "please continue")
  await w.idle()
  const compacted = await status(w.api.json("POST", `/api/sessions/${id}/compact`))
  await w.idle()
  const after = await w.events(id)
  const recovered = compacted === 200 || after.some((event) => event.kind === "assistant_msg" && event.text === "Continuing.")
  expect({ recovered, last: after.at(-1)!.text }).toMatchObject({ recovered: true })
})
