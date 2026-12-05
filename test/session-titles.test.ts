import { writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import { nameSession } from "../src/daemon/core/titles.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import { engineWorld, say } from "./engine-helpers.ts"

const LONG = "https://github.com/acme/web-access を https://github.com/alice/fork に移植して、\nテストも通るようにしてください。"

const isTitle = (call: LlmCall) => call.cacheKey === "hortus:session-title"

test("a long first message is replaced by a short title the model writes, and the title is charged to the session", async () => {
  const w = engineWorld([say("ok")])
  w.ctx.llm = ((inner) => async (call: LlmCall) => (isTitle(call) ? { ...(await inner(call)), usd: 0.002 } : inner(call)))(w.ctx.llm)
  w.llm.title = "\n  web-access   をフォークに移植 \nThis title says what was asked."
  const id = await w.start({ text: LONG })

  expect(w.row(id)).toMatchObject({ title: "web-access をフォークに移植" })
  expect(w.row(id).usage_usd).toBeCloseTo(0.012)
  expect(w.llm.titles).toHaveLength(1)
  expect(w.llm.titles[0]!.messages[0]!.content).toEqual([
    { type: "text", text: expect.stringMatching(/^(=+[0-9a-f]+=+)\n([^]*)\n\1\n\nWrite the title for the request above\.$/) },
  ])
  expect(w.llm.titles[0]!.messages[0]!.content[0]).toMatchObject({ text: expect.stringContaining(LONG) })
})

test("a short one-line message is kept as the title without asking the model", async () => {
  const w = engineWorld([say("ok")])
  w.llm.title = "Something else"
  const id = await w.start({ text: "Fix the login bug" })

  expect(w.row(id).title).toBe("Fix the login bug")
  expect(w.llm.titles).toEqual([])
})

test("a title the person typed before the model answered is kept", async () => {
  const w = engineWorld([say("ok")])
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const inner = w.ctx.llm
  w.ctx.llm = async (call) => (isTitle(call) ? (await held, inner(call)) : inner(call))
  w.llm.title = "Port web-access"
  const id = await w.start({ text: LONG })

  await w.api.json("PATCH", `/api/sessions/${id}`, { title: "My own name" })
  release()
  await new Promise((resolve) => setImmediate(resolve))
  expect(w.row(id).title).toBe("My own name")
})

test("the first line stays the title when the model gives no usable answer", async () => {
  const w = engineWorld([say("ok")])
  w.llm.title = "  \n"
  const id = await w.start({ text: LONG })
  expect(w.row(id).title).toBe(LONG.split("\n")[0])
})

test("a title cut off by the output limit is not used", async () => {
  const w = engineWorld([say("ok")])
  w.ctx.llm = ((inner) => async (call: LlmCall) => (isTitle(call) ? { ...(await inner(call)), stopReason: "max_tokens" as const } : inner(call)))(w.ctx.llm)
  w.llm.title = "Port web-acc"
  const id = await w.start({ text: LONG })
  expect(w.row(id).title).toBe(LONG.split("\n")[0])
})

test("no title is requested while hortus is paused", async () => {
  const w = engineWorld([say("ok")])
  const id = await w.start({ text: "Fix the login bug" })
  writeFileSync(w.ctx.paths.paused, "1")
  await nameSession(w.ctx, id, LONG)
  expect(w.llm.titles).toEqual([])
})
