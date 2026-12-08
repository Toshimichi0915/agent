import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { compact } from "../src/daemon/engine/run.ts"
import type { LlmMessage } from "../src/daemon/llm/index.ts"
import { say } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"

test("compact reaches the 256-byte cap when starting unshortened on a smaller-context model", async () => {
  const { ctx, alice, teamWs } = world()
  const id = addSession(ctx, teamWs, { actor: alice })
  const session = getSession(ctx, id)!
  const w = getWorkspace(ctx, teamWs)!

  const chunk = "a".repeat(36 * 1024)
  const messages: LlmMessage[] = Array.from({ length: 75 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `msg-${i}: ${chunk}` }],
  }))

  const seenBytes: number[] = []
  ctx.llm = async (call) => {
    const bytes = Buffer.byteLength(JSON.stringify(call.messages))
    seenBytes.push(bytes)
    const tokens = Math.ceil(bytes / 3)
    if (tokens > 24_000) throw new Error(`400 prompt is too long: ${tokens} tokens > 24000 maximum`)
    return say("Compacted summary.", { usd: 0 })
  }

  const ok = await compact(ctx, session, w, {
    system: "sys",
    schema: [],
    names: new Set(),
    trigger: "manual",
    still: () => session,
    messages,
  })

  expect(ok).toBe(true)
  expect(seenBytes.length).toBe(5)
  expect(Math.ceil(seenBytes.at(-1)! / 3)).toBeLessThanOrEqual(24_000)
})
