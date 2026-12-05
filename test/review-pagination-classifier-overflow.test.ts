import { expect, test } from "vitest"

import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import { classify } from "../src/daemon/engine/classifier.ts"
import { say } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"

test("classifier compacts history to fit a 200k-context classifier model when context_tokens uses the 1M default", async () => {
  const { ctx, alice, teamWs } = world()
  const id = addSession(ctx, teamWs, { actor: alice, mode: "execution" })
  const session = getSession(ctx, id)!
  appendEvent(ctx, session, "user_msg", { text: "Run the test suite.", userId: alice.id })
  const bigArg = "x".repeat(15_000)
  for (let i = 0; i < 50; i++) {
    appendEvent(ctx, session, "tool_call", { callId: `c${i}`, name: "Bash", args: { command: `echo ${i} ${bigArg}` } })
  }

  ctx.llm = async (call) => {
    const tokens = Math.ceil(Buffer.byteLength(JSON.stringify(call.messages)) / 3)
    if (tokens > 200_000) throw new Error(`400 prompt is too long: ${tokens} tokens > 200000 maximum`)
    return say("no", { usd: 0 })
  }

  const verdict = await classify(ctx, session, "C", { callId: "c_next", name: "Bash", args: { command: "npm test" } }, new AbortController().signal)
  expect(verdict.failed).toBeUndefined()
  expect(verdict.allowed).toBe(true)
})
