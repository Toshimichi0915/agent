import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test, vi } from "vitest"

import { createLlm, setProvider } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { world } from "./helpers.ts"

const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
const dataSse = (chunks: (object | string)[]) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("")

test("LLM clients ignore ambient ANTHROPIC_BASE_URL, OPENAI_BASE_URL, OPENAI_ORG_ID and OPENAI_PROJECT_ID env vars", async () => {
  const seenUrls: string[] = []
  const origFetch = globalThis.fetch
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
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ])
  const chatReply = dataSse([
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
    "[DONE]",
  ])
  const respReply = sse([
    {
      type: "response.completed",
      response: {
        id: "r1",
        object: "response",
        status: "completed",
        model: "m",
        output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
  ])

  const thirdPartyHeaders: IncomingMessage["headers"][] = []
  const thirdParty = createServer((req, res: ServerResponse) => {
    thirdPartyHeaders.push(req.headers)
    res.writeHead(200, { "content-type": "text/event-stream" }).end(req.url?.endsWith("/responses") ? respReply : chatReply)
  })
  await new Promise<void>((resolve) => thirdParty.listen(0, "127.0.0.1", resolve))
  const thirdPartyUrl = `http://127.0.0.1:${(thirdParty.address() as AddressInfo).port}`

  const savedEnv = {
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    OPENAI_ORG_ID: process.env.OPENAI_ORG_ID,
    OPENAI_PROJECT_ID: process.env.OPENAI_PROJECT_ID,
  }
  process.env.ANTHROPIC_BASE_URL = "https://hijack-anthropic.example"
  process.env.OPENAI_BASE_URL = "https://hijack-openai.example/v1"
  process.env.OPENAI_ORG_ID = "org-secret-ambient"
  process.env.OPENAI_PROJECT_ID = "proj-secret-ambient"

  onTestFinished(() => {
    vi.stubGlobal("fetch", origFetch)
    thirdParty.closeAllConnections()
    thirdParty.close()
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith(thirdPartyUrl)) return origFetch(input, init)
      seenUrls.push(url)
      const body = url.endsWith("/messages") ? antReply : url.endsWith("/responses") ? respReply : chatReply
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    }),
  )

  const { ctx } = world()
  setProvider(ctx, "anthropic", { api: "anthropic", apiKey: "sk-ant" })
  setProvider(ctx, "openai", { api: "openai_responses", apiKey: "sk-oai" })
  setProvider(ctx, "openai-chat", { api: "openai_chat", apiKey: "sk-oai" })
  setProvider(ctx, "openrouter", { api: "openai_chat", apiKey: "sk-or", baseUrl: thirdPartyUrl })
  setProvider(ctx, "openrouter-resp", { api: "openai_responses", apiKey: "sk-or", baseUrl: thirdPartyUrl })
  const llm = createLlm(ctx)
  const messages = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }]

  const price = { input: 1, output: 2 }
  modelsFor(ctx, null).agent = { provider: "anthropic", model: "claude-haiku-5-5", usd_per_mtok: price }
  await llm({ role: "agent", workspaceId: null, system: "s", messages })
  modelsFor(ctx, null).agent = { provider: "openai", model: "gpt-4o-mini", usd_per_mtok: price }
  await llm({ role: "agent", workspaceId: null, system: "s", messages })
  modelsFor(ctx, null).agent = { provider: "openai-chat", model: "gpt-4o-mini", usd_per_mtok: price }
  await llm({ role: "agent", workspaceId: null, system: "s", messages })

  expect(seenUrls).toEqual(["https://api.anthropic.com/v1/messages", "https://api.openai.com/v1/responses", "https://api.openai.com/v1/chat/completions"])

  modelsFor(ctx, null).agent = { provider: "openrouter", model: "gpt-4o-mini", usd_per_mtok: price }
  await llm({ role: "agent", workspaceId: null, system: "s", messages })
  modelsFor(ctx, null).agent = { provider: "openrouter-resp", model: "gpt-4o-mini", usd_per_mtok: price }
  await llm({ role: "agent", workspaceId: null, system: "s", messages })
  expect(thirdPartyHeaders).toHaveLength(2)
  for (const headers of thirdPartyHeaders) {
    expect(headers["openai-organization"]).toBeUndefined()
    expect(headers["openai-project"]).toBeUndefined()
  }
})
