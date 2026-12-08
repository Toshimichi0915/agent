import { expect, test } from "vitest"

import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import { urlGiven } from "../src/daemon/engine/classifier.ts"
import { addSession, world } from "./helpers.ts"

test("an address that a public chat message closes with Japanese punctuation or brackets counts as given", () => {
  const w = world()
  const id = addSession(w.ctx, w.teamWs, { actor: w.alice, mode: "plan" })
  appendEvent(w.ctx, { id, mode: "plan" }, "trigger_msg", {
    text: "このページを要約してください：https://example.com/docs。参考：「https://example.org/guide」、（https://example.net/faq）",
    integrity: "TAINTED",
    confidentiality: "PUBLIC",
  })
  const session = getSession(w.ctx, id)!

  expect(urlGiven(w.ctx, session, "https://example.com/docs")).toBe(true)
  expect(urlGiven(w.ctx, session, "https://example.org/guide")).toBe(true)
  expect(urlGiven(w.ctx, session, "https://example.net/faq")).toBe(true)
})
