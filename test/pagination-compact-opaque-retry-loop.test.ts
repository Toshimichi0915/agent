import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { compact } from "../src/daemon/engine/run.ts"
import type { LlmMessage } from "../src/daemon/llm/index.ts"
import { addSession, world } from "./helpers.ts"

test("compact does not resend identical unshrinkable overflowing messages multiple times when opaque blocks were already stripped", async () => {
  const { ctx, alice, teamWs } = world()
  const id = addSession(ctx, teamWs, { actor: alice })
  const session = getSession(ctx, id)!
  const w = getWorkspace(ctx, teamWs)!

  const messages: LlmMessage[] = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      content: [
        { type: "opaque", source: "anthropic:m", data: { type: "thinking", thinking: "t", signature: "s" } },
        { type: "tool_use", id: "c1", name: "Read", input: { path: "a.txt" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", callId: "c1", name: "Read", content: [{ type: "text", text: "short" }], isError: false }] },
  ]

  let attempts = 0
  ctx.llm = async () => {
    attempts++
    throw new Error("400 prompt is too long: 210000 tokens > 200000 maximum")
  }

  await expect(
    compact(ctx, session, w, {
      system: "sys",
      schema: [],
      names: new Set(["Read"]),
      trigger: "auto",
      still: () => session,
      messages,
      overflowed: true,
    }),
  ).rejects.toThrow(/prompt is too long/)

  expect(attempts).toBe(1)
})
