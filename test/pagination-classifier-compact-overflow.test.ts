import { expect, test } from "vitest"

import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import { classify } from "../src/daemon/engine/classifier.ts"
import { say } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"

test("classifier does not inflate short entries or falsely deny with Overflow when compacting history fits a smaller classifier model", async () => {
  const { ctx, alice, teamWs } = world()
  const id = addSession(ctx, teamWs, { actor: alice, mode: "execution" })
  const session = getSession(ctx, id)!
  appendEvent(ctx, session, "user_msg", { text: "Inspect the repository and run tests.", userId: alice.id })

  for (let i = 0; i < 1600; i++) {
    appendEvent(ctx, session, "tool_call", { callId: `ls_${i}`, name: "LS", args: {} })
  }
  const bigArg = "x".repeat(15_000)
  for (let i = 0; i < 50; i++) {
    appendEvent(ctx, session, "tool_call", { callId: `sh_${i}`, name: "Bash", args: { command: `echo ${i} ${bigArg}` } })
  }

  const seenBytes: number[] = []
  ctx.llm = async (call) => {
    const bytes = Buffer.byteLength(JSON.stringify(call.messages))
    seenBytes.push(bytes)
    const tokens = Math.ceil(bytes / 3)
    if (tokens > 32_000) throw new Error(`400 prompt is too long: ${tokens} tokens > 32000 maximum`)
    return say("no", { usd: 0 })
  }

  const verdict = await classify(ctx, session, "C", { callId: "c_next", name: "Bash", args: { command: "npm test" } }, new AbortController().signal)
  expect(verdict.failed).toBeUndefined()
  expect(verdict.allowed).toBe(true)
  for (let i = 1; i < seenBytes.length; i++) {
    expect(seenBytes[i]!).toBeLessThan(seenBytes[i - 1]!)
  }
})
