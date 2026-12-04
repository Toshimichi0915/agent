import { expect, test } from "vitest"
import { ADAPTERS } from "../src/daemon/engine/web-services.ts"

test("Jina Reader's JSON error answer is not taken as the page's text", () => {
  const answer = JSON.stringify({ code: 451, name: "SecurityCompromiseError", readableMessage: "SecurityCompromiseError: Domain blocked" })
  expect(ADAPTERS.jina.page!(answer, "https://example.com/")).toBeNull()
})
