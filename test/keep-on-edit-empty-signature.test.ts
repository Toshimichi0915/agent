import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { compact } from "../src/daemon/engine/run.ts"
import { stripOpaque } from "../src/daemon/engine/transcript.ts"
import { createLlm, setProvider, type LlmMessage } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { say } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"

const dataSse = (items: unknown[]) => items.map((item) => `data: ${typeof item === "string" ? item : JSON.stringify(item)}\n\n`).join("")

test("OpenAI Chat Completions keeps Gemini reasoning_details on edit even when signature is empty string or a Gemini thought signature", async () => {
  const { ctx } = world()
  let mode: "empty-sig" | "gemini-sig" = "empty-sig"
  const server = createServer((_req, res) => {
    const toolCall = [{ index: 0, id: "call_1", type: "function", function: { name: "LS", arguments: "{}" } }]
    const reasoningDetails =
      mode === "empty-sig"
        ? [{ type: "reasoning.text", index: 0, format: "google-gemini-v1", text: "step 1", signature: "" }]
        : [{ type: "reasoning.text", index: 0, format: "google-gemini-v1", text: "step 1", signature: "gemini_thought_sig" }]
    res.writeHead(200, { "content-type": "text/event-stream" }).end(
      dataSse([
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "google/gemini-2.5-pro",
          choices: [{ index: 0, delta: { role: "assistant", reasoning_details: reasoningDetails, tool_calls: toolCall }, finish_reason: "tool_calls" }],
        },
        "[DONE]",
      ]),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  setProvider(ctx, "gw", { api: "openai_chat", apiKey: "sk-test", baseUrl: url })
  modelsFor(ctx, null).agent = { provider: "gw", model: "google/gemini-2.5-pro", usd_per_mtok: { input: 1, output: 2 } }
  const llm = createLlm(ctx)

  const emptySigReply = await llm({
    role: "agent",
    workspaceId: null,
    system: "s",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  })
  const emptyMessages: LlmMessage[] = [{ role: "assistant", content: [...emptySigReply.content] }]
  expect(stripOpaque(emptyMessages)).toBe(false)
  expect(emptyMessages[0]!.content[0]).toMatchObject({ type: "opaque", keepOnEdit: true })

  mode = "gemini-sig"
  const geminiSigReply = await llm({
    role: "agent",
    workspaceId: null,
    system: "s",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  })
  const geminiMessages: LlmMessage[] = [{ role: "assistant", content: [...geminiSigReply.content] }]
  expect(stripOpaque(geminiMessages)).toBe(false)
  expect(geminiMessages[0]!.content[0]).toMatchObject({ type: "opaque", keepOnEdit: true })
})

test("compact falls back to stripping keepOnEdit reasoning blocks when they cause a context overflow", async () => {
  const { ctx, alice, teamWs } = world()
  const id = addSession(ctx, teamWs, { actor: alice })
  const session = getSession(ctx, id)!
  const w = getWorkspace(ctx, teamWs)!

  const messages: LlmMessage[] = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      content: [
        { type: "opaque", keepOnEdit: true, source: "openai_chat:gw:deepseek", data: { reasoning_content: "x".repeat(50_000) } },
        { type: "tool_use", id: "c1", name: "LS", input: {} },
      ],
    },
    { role: "user", content: [{ type: "tool_result", callId: "c1", name: "LS", content: [{ type: "text", text: "ok" }], isError: false }] },
  ]

  const sawOpaque: boolean[] = []
  ctx.llm = async (call) => {
    const hasOpaque = call.messages.some((m) => m.content.some((b) => b.type === "opaque"))
    sawOpaque.push(hasOpaque)
    if (hasOpaque) throw new Error("400 prompt is too long: 210000 tokens > 200000 maximum")
    return say("Summary of work.", { usd: 0 })
  }

  const ok = await compact(ctx, session, w, {
    system: "sys",
    schema: [],
    names: new Set(["LS"]),
    trigger: "auto",
    still: () => session,
    messages,
    overflowed: true,
  })
  expect(ok).toBe(true)
  expect(sawOpaque).toEqual([true, false])
})
