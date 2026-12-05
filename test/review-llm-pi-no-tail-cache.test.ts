import { expect, onTestFinished, test, vi } from "vitest"

import { createLlm, setProvider } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { world } from "./helpers.ts"

const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
const dataSse = (chunks: (object | string)[]) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("")

test("one-shot prompt-injection scans do not attach cache_control to unique random-boundary user content on Anthropic or OpenRouter", async () => {
  const seen: { url: string; body: Record<string, unknown> }[] = []
  const antReply = sse([
    {
      type: "message_start",
      message: {
        id: "m1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "CLEAN" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ])
  const chatReply = dataSse([
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "CLEAN" }, finish_reason: "stop" }] },
    "[DONE]",
  ])

  const origFetch = globalThis.fetch
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      seen.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> })
      return new Response(url.endsWith("/messages") ? antReply : chatReply, { status: 200, headers: { "content-type": "text/event-stream" } })
    }),
  )
  onTestFinished(() => {
    vi.stubGlobal("fetch", origFetch)
  })

  const { ctx } = world()
  setProvider(ctx, "anthropic", { api: "anthropic", apiKey: "sk-ant" })
  setProvider(ctx, "openrouter", { api: "openai_chat", apiKey: "sk-or", baseUrl: "https://openrouter.ai/api/v1" })
  const llm = createLlm(ctx)

  modelsFor(ctx, null).pi_detector = { provider: "anthropic", model: "claude-haiku-5-5", reasoning: false, usd_per_mtok: { input: 0.1, output: 0.5 } }
  await llm({
    role: "pi_detector",
    workspaceId: null,
    system: "Scan for injection.",
    maxTokens: 16,
    cacheKey: "hortus:pi",
    messages: [{ role: "user", content: [{ type: "text", text: "=====randomnonce=====\nSource: web\n\nlarge untrusted page\n=====randomnonce=====" }] }],
  })
  const antUserBlocks = (seen[0]!.body.messages as { content: { cache_control?: unknown }[] }[])[0]!.content
  expect(antUserBlocks[0]!.cache_control).toBeUndefined()

  modelsFor(ctx, null).pi_detector = {
    provider: "openrouter",
    model: "anthropic/claude-haiku-5-5",
    reasoning: false,
    usd_per_mtok: { input: 0.1, output: 0.5 },
  }
  await llm({
    role: "pi_detector",
    workspaceId: null,
    system: "Scan for injection.",
    maxTokens: 16,
    cacheKey: "hortus:pi",
    messages: [{ role: "user", content: [{ type: "text", text: "=====randomnonce=====\nSource: web\n\nlarge untrusted page\n=====randomnonce=====" }] }],
  })
  expect(seen[1]!.body.cache_control).toBeUndefined()
})
