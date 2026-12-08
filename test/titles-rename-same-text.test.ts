import { expect, test } from "vitest"

import type { LlmCall } from "../src/daemon/llm/index.ts"
import { engineWorld, say } from "./engine-helpers.ts"

const LONG = "Please port the web-access repository to our fork and make the tests pass.\nKeep the history."

test("a title the person saved before the model answered is kept even when it matches the first line", async () => {
  const w = engineWorld([say("ok")])
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const inner = w.ctx.llm
  w.ctx.llm = async (call: LlmCall) => (call.cacheKey === "hortus:session-title" ? (await held, inner(call)) : inner(call))
  w.llm.title = "Port web-access"
  const id = await w.start({ text: LONG })

  await w.api.json("PATCH", `/api/sessions/${id}`, { title: LONG.split("\n")[0] })
  release()
  await new Promise((resolve) => setImmediate(resolve))
  expect(w.row(id).title).toBe(LONG.split("\n")[0])
})
