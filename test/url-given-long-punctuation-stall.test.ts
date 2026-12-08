import { expect, test } from "vitest"

import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import { urlGiven } from "../src/daemon/engine/classifier.ts"
import { addSession, world } from "./helpers.ts"

test("checking whether an address was given takes little time even when a fetched page ends an address in a long run of punctuation", () => {
  const w = world()
  const id = addSession(w.ctx, w.teamWs, { actor: w.alice, mode: "plan" })
  appendEvent(w.ctx, { id, mode: "plan" }, "user_msg", { text: "research the topic" })
  appendEvent(w.ctx, { id, mode: "plan" }, "tool_result", { name: "web_fetch", output: `see https://a.example/${"_".repeat(60_000)}` })

  const started = performance.now()
  expect(urlGiven(w.ctx, getSession(w.ctx, id)!, "https://b.example/")).toBe(false)
  expect(performance.now() - started).toBeLessThan(200)
})
