import { expect, test } from "vitest"

import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import { urlGiven } from "../src/daemon/engine/classifier.ts"
import { addSession, world } from "./helpers.ts"

test("an address with non-ASCII characters counts as given when the same address was written in a public chat message", () => {
  const w = world()
  const id = addSession(w.ctx, w.teamWs, { actor: w.alice, mode: "plan" })
  appendEvent(w.ctx, { id, mode: "plan" }, "trigger_msg", {
    text: "please summarise https://ja.wikipedia.org/wiki/東京 and https://münchen.example/info and https://example.com/{id}",
    integrity: "TAINTED",
    confidentiality: "PUBLIC",
  })
  const session = getSession(w.ctx, id)!

  expect(urlGiven(w.ctx, session, "https://ja.wikipedia.org/wiki/東京")).toBe(true)
  expect(urlGiven(w.ctx, session, "https://münchen.example/info")).toBe(true)
  expect(urlGiven(w.ctx, session, "https://example.com/{id}")).toBe(true)
})
