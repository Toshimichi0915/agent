import type Anthropic from "@anthropic-ai/sdk"
import { expect, test } from "vitest"
import type { LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("after a Console rollback, Enter Execution still carries the user's original request into Execution", async () => {
  const w = engineWorld([say("Done in execution."), say("Plan answer."), say("Executing.")])
  const id = await w.start({ text: "please rename foo to bar", entryMode: "direct_execution" })
  await w.api.json("POST", `/api/sessions/${id}/rollback`)
  await w.send(id, "actually, also check the tests")
  expect(w.row(id)).toMatchObject({ mode: "plan", status: "waiting" })
  // The Plan agent sees the original request (seeded from before the phase reset).
  expect(JSON.stringify(w.llm.calls[1]!.messages)).toContain("please rename foo to bar")

  // The session is clean, so one-click Execution is allowed and must "carry forward clean Plan turns".
  await w.api.json("POST", `/api/sessions/${id}/enter-execution`, { text: "go ahead" })
  await w.idle()
  expect(w.row(id).mode).toBe("execution")
  const execution = JSON.stringify(w.llm.calls[2]!.messages)
  expect(execution).toContain("actually, also check the tests")
  expect(execution).toContain("please rename foo to bar")
})

test("a reply whose only text is whitespace is not replayed as a whitespace-only text block", async () => {
  const blank: LlmReply = {
    content: [{ type: "text", text: "\n\n", citations: null }, { type: "tool_use", id: "call_ws", name: "LS", input: {} } as Anthropic.ToolUseBlock],
    stopReason: "tool_use",
    tokensIn: 100,
    tokensOut: 10,
    usd: 0.01,
  }
  const w = engineWorld([blank, say("Listed.")], { ls: () => ({ entries: [], truncated: false, uploads: [] }) })
  const id = await w.start({ text: "list" })
  w.llm.script.push(say("Again."))
  await w.send(id, "and again")

  // The Messages API rejects text blocks that contain only whitespace ("text content blocks must contain non-whitespace text").
  const replayed = w.llm.calls[2]!.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: "text" as const, text: m.content }]))
  const blanks = replayed.filter((block) => block.type === "text" && !(block as Anthropic.TextBlockParam).text.trim())
  expect(blanks).toEqual([])
})
