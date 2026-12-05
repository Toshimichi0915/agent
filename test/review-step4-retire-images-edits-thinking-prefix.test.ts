import { expect, test } from "vitest"

import type { LlmMessage, LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

// What the default agent model (claude-opus-5-5, adaptive thinking always on) sends back: an opaque thinking block, then the call.
const thinkingThen = (reply: LlmReply): LlmReply => ({
  ...reply,
  content: [{ type: "opaque", source: "anthropic:anthropic:claude-opus-5-5", data: { type: "thinking", thinking: "", signature: "sig" } }, ...reply.content],
})

test("within one run the history sent before a replayed thinking block is never edited (preserved thinking's history-editing check)", async () => {
  const shots = Array.from({ length: 21 }, () => thinkingThen(use(["browser_screenshot", {}])))
  const w = engineWorld([...shots, say("Done.")], { browser: () => ({ text: "page", url: "https://example.com/", png: PNG }) })
  w.ctx.db.run("UPDATE workspaces SET default_max_turns = 100 WHERE id = ?", w.teamWs)
  await w.start({ text: "take many screenshots", entryMode: "direct_execution" })
  expect(w.llm.calls).toHaveLength(22)

  const thinks = (message: LlmMessage) => message.content.some((block) => block.type === "opaque")
  const plain = (messages: LlmMessage[]) =>
    JSON.stringify(messages.map((message) => ({ ...message, content: message.content.filter((block) => block.type !== "opaque") })))
  const edited: [number, number][] = []
  w.llm.calls.forEach((later, j) => {
    w.llm.calls.slice(0, j).forEach((earlier, i) => {
      const produced = earlier.messages
      const reply = later.messages[produced.length]
      if (reply && thinks(reply) && plain(later.messages.slice(0, produced.length)) !== plain(produced)) edited.push([i, j])
    })
  })
  expect(edited).toEqual([])
  expect(JSON.stringify(w.llm.calls.at(-1)!.messages)).toContain("An earlier image is no longer shown")
  expect(w.llm.calls.at(-2)!.messages.some(thinks)).toBe(true)
})
