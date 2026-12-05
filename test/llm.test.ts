import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import Anthropic from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { expect, onTestFinished, test, vi } from "vitest"

import { createCliApp } from "../src/daemon/cli-server.ts"
import { configSchema, loadConfig, withLegacyModels } from "../src/daemon/config.ts"
import { nowIso, sealJson } from "../src/daemon/crypto.ts"
import { retireOldImages, stripOpaque } from "../src/daemon/engine/transcript.ts"
import { createLlm, failureText, listProviders, setProvider, type LlmMessage } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import type { ProviderModelOption, Snapshot } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { world } from "./helpers.ts"

type Seen = { method: string; path: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> | null }

const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
const dataSse = (chunks: (object | string)[]) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("")

const ANTHROPIC_REPLY = sse([
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "m",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_1" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Listing " } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "files." } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"command":' } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"ls"}' } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 50 } },
  { type: "message_stop" },
])

async function mockServer(respond: (res: ServerResponse, seen: Seen) => void) {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      const request: Seen = {
        method: req.method ?? "GET",
        path: req.url ?? "",
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null,
      }
      seen.push(request)
      respond(res, request)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, seen }
}

const OPUS_PRICE = { input: 4, output: 20 }
const HAIKU_PRICE = { input: 0.1, output: 0.5 }
const GPT54_PRICE = { input: 1.25, output: 10 }
const TEST_PRICE = { input: 1, output: 2 }

async function provider(respond: (res: ServerResponse, seen: Seen) => void) {
  const { ctx } = world()
  const { url, seen } = await mockServer(respond)
  setProvider(ctx, "anthropic", { api: "anthropic", apiKey: " sk-test ", baseUrl: url })
  const models = modelsFor(ctx, null)
  models.agent = { provider: "anthropic", model: "claude-opus-5-5", effort: "high", usd_per_mtok: OPUS_PRICE }
  models.classifier_stage1 = { provider: "anthropic", model: "claude-haiku-5-5", reasoning: false, max_tokens: 8, usd_per_mtok: HAIKU_PRICE }
  models.classifier_stage2 = { provider: "anthropic", model: "claude-opus-5-5", effort: "medium", usd_per_mtok: OPUS_PRICE }
  models.pi_detector = { provider: "anthropic", model: "claude-haiku-5-5", reasoning: false, usd_per_mtok: HAIKU_PRICE }
  return { ctx, url, seen, llm: createLlm(ctx) }
}

const anthropicStream = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" }).end(ANTHROPIC_REPLY)
const msg = (text: string): LlmMessage[] => [{ role: "user", content: [{ type: "text", text }] }]

test("Anthropic streams from the provider, caches the prompt tail, preserves opaque thinking and prices cached tokens", async () => {
  const { llm, seen } = await provider(anthropicStream)
  const tools = [{ name: "Bash", description: "Run a command.", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]

  const reply = await llm({ role: "agent", workspaceId: null, system: "You are helpful.", messages: msg("list the files"), tools })

  expect(reply.content).toMatchObject([
    { type: "opaque", source: "anthropic:anthropic:claude-opus-5-5", data: { type: "thinking", thinking: "hmm", signature: "sig_1" } },
    { type: "text", text: "Listing files." },
    { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
  ])
  expect(reply).toMatchObject({ stopReason: "tool_use", tokensIn: 1300, tokensOut: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 })
  expect(reply.usd).toBeCloseTo(((100 + 1000 * 0.1 + 200 * 1.25) * 4 + 50 * 20) / 1_000_000, 10)
  expect(seen).toHaveLength(1)
  expect(seen[0]!.path).toBe("/v1/messages")
  expect(seen[0]!.headers.authorization ?? seen[0]!.headers["x-api-key"]).toMatch(/^(Bearer )?sk-test$/)
  expect(seen[0]!.body).toMatchObject({
    model: "claude-opus-5-5",
    stream: true,
    max_tokens: 16000,
    system: [{ type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "list the files", cache_control: { type: "ephemeral" } }] }],
    tools: [{ name: "Bash", description: "Run a command.", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  })

  await llm({
    role: "agent",
    workspaceId: null,
    system: "You are helpful.",
    messages: [
      ...msg("list the files"),
      { role: "assistant", content: reply.content },
      { role: "user", content: [{ type: "tool_result", callId: "toolu_1", content: [{ type: "text", text: "a.ts" }], isError: false }] },
    ],
    tools,
  })
  expect(seen[1]!.body!.messages).toMatchObject([
    { role: "user", content: [{ type: "text", text: "list the files" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm", signature: "sig_1" },
        { type: "text", text: "Listing files." },
        { type: "tool_use", id: "toolu_1" },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", cache_control: { type: "ephemeral" } }] },
  ])
})

test("Anthropic strips trailing /v1 from baseUrl, avoids adaptive thinking on haiku-4.5/claude-4.5 and keeps classifier cache markers", async () => {
  const { ctx, url, seen, llm } = await provider(anthropicStream)
  setProvider(ctx, "anthropic", { api: "anthropic", apiKey: "sk-test", baseUrl: `${url}/v1` })
  await llm({
    role: "classifier_stage1",
    workspaceId: null,
    system: "Answer yes or no.",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "history", cache: true },
          { type: "text", text: "candidate" },
        ],
      },
    ],
    maxTokens: 8,
  })
  expect(seen[0]!.path).toBe("/v1/messages")
  expect(seen[0]!.body).toMatchObject({
    model: "claude-haiku-5-5",
    max_tokens: 8,
    thinking: { type: "disabled" },
    output_config: { effort: "low" },
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "history", cache_control: { type: "ephemeral" } },
          { type: "text", text: "candidate" },
        ],
      },
    ],
  })
  expect(seen[0]!.body!.tools).toBeUndefined()

  modelsFor(ctx, null).agent = { provider: "anthropic", model: "anthropic/claude-haiku-4.5", effort: "high", usd_per_mtok: HAIKU_PRICE }
  await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  expect(seen[1]!.body!.thinking).toBeUndefined()
  expect(seen[1]!.body!.output_config).toBeUndefined()
})

test("Anthropic honors cacheUpTo to preserve an earlier cache prefix or skip message tail caching", async () => {
  const { llm, seen } = await provider(anthropicStream)
  const three: LlmMessage[] = [
    { role: "user", content: [{ type: "text", text: "first" }] },
    { role: "assistant", content: [{ type: "text", text: "reply" }] },
    { role: "user", content: [{ type: "text", text: "compact now" }] },
  ]

  await llm({ role: "agent", workspaceId: null, system: "You are helpful.", messages: three, cacheUpTo: 1 })
  expect(seen[0]!.body!.system).toMatchObject([{ type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } }])
  expect(seen[0]!.body!.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "first", cache_control: { type: "ephemeral" } }] },
    { role: "assistant", content: [{ type: "text", text: "reply" }] },
    { role: "user", content: [{ type: "text", text: "compact now" }] },
  ])

  await llm({ role: "agent", workspaceId: null, system: "You are helpful.", messages: three, cacheUpTo: 0 })
  expect(seen[1]!.body!.system).toMatchObject([{ type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } }])
  expect(seen[1]!.body!.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "first" }] },
    { role: "assistant", content: [{ type: "text", text: "reply" }] },
    { role: "user", content: [{ type: "text", text: "compact now" }] },
  ])
})

test("OpenAI Chat Completions streams text, merged reasoning_details, tool calls, lifted images and prices cached tokens without double counting", async () => {
  const { ctx } = world()
  const { url, seen } = await mockServer((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" }).end(
      dataSse([
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-5.4",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", reasoning: "raw", reasoning_details: [{ type: "reasoning.text", index: 0, text: "Let me " }] },
              finish_reason: null,
            },
          ],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-5.4",
          choices: [{ index: 0, delta: { reasoning_details: [{ type: "reasoning.text", index: 0, text: "check." }] }, finish_reason: null }],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-5.4",
          choices: [{ index: 0, delta: { reasoning_details: [{ type: "reasoning.text", index: 0, signature: "sig_1" }] }, finish_reason: null }],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-5.4",
          choices: [{ index: 0, delta: { content: "Checking " }, finish_reason: null }],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-5.4",
          choices: [{ index: 0, delta: { content: "screen." }, finish_reason: null }],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-5.4",
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "Bash", arguments: '{"command":' } }] },
              finish_reason: null,
            },
          ],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-5.4",
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }, finish_reason: null }],
        },
        { id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt-5.4", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-5.4",
          choices: [],
          usage: { prompt_tokens: 1500, completion_tokens: 40, total_tokens: 1540, prompt_tokens_details: { cached_tokens: 1000 } },
        },
        "[DONE]",
      ]),
    )
  })
  setProvider(ctx, "openai-gw", { api: "openai_chat", apiKey: "sk-openai-test", baseUrl: url })
  modelsFor(ctx, null).agent = { provider: "openai-gw", model: "gpt-5.4", effort: "high", usd_per_mtok: GPT54_PRICE }
  const llm = createLlm(ctx)

  const reply = await llm({
    role: "agent",
    workspaceId: null,
    system: "You are hortus.",
    cacheKey: "hortus:agent:s_1",
    tools: [{ name: "Bash", description: "Run shell.", inputSchema: { type: "object", properties: { command: { type: "string" } } } }],
    messages: [
      ...msg("check page"),
      {
        role: "assistant",
        content: [
          { type: "opaque", source: "anthropic:anthropic:claude-opus-5-5", data: { type: "thinking" } },
          { type: "tool_use", id: "call_0", name: "browser_screenshot", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            callId: "call_0",
            content: [
              { type: "text", text: "shot" },
              { type: "image", mimeType: "image/png", data: "QUFB" },
            ],
            isError: false,
          },
        ],
      },
    ],
  })

  expect(seen[0]!.path).toBe("/chat/completions")
  expect(seen[0]!.headers.authorization).toBe("Bearer sk-openai-test")
  expect(seen[0]!.body).toMatchObject({
    model: "gpt-5.4",
    stream: true,
    stream_options: { include_usage: true },
    prompt_cache_key: "hortus:agent:s_1",
    reasoning_effort: "high",
    tool_choice: "auto",
  })
  const sentMessages = seen[0]!.body!.messages as { role: string; content: unknown; tool_call_id?: string }[]
  expect(sentMessages[0]).toEqual({ role: "system", content: "You are hortus." })
  expect(sentMessages[3]).toMatchObject({ role: "tool", tool_call_id: "call_0" })
  expect(String(sentMessages[3]!.content)).toContain("attached in the next user message")
  expect(sentMessages[4]).toEqual({ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,QUFB" } }] })

  expect(reply.content).toEqual([
    {
      type: "opaque",
      source: "openai_chat:openai-gw:gpt-5.4",
      data: { reasoning_details: [{ type: "reasoning.text", index: 0, text: "Let me check.", signature: "sig_1" }] },
    },
    { type: "text", text: "Checking screen." },
    { type: "tool_use", id: "call_abc", name: "Bash", input: { command: "ls" } },
  ])
  expect(reply).toMatchObject({ stopReason: "tool_use", tokensIn: 1500, tokensOut: 40, cacheReadTokens: 1000 })
  expect(reply.usd).toBeCloseTo((500 * 1.25 + 1000 * 0.125 + 40 * 10) / 1_000_000, 10)

  await llm({
    role: "agent",
    workspaceId: null,
    system: "You are hortus.",
    messages: [
      ...msg("go"),
      { role: "assistant", content: reply.content },
      { role: "user", content: [{ type: "tool_result", callId: "call_abc", content: [{ type: "text", text: "ok" }], isError: false }] },
    ],
  })
  const replayed = (seen[1]!.body!.messages as Record<string, unknown>[])[2]!
  expect(replayed.reasoning_details).toEqual([{ type: "reasoning.text", index: 0, text: "Let me check.", signature: "sig_1" }])
  expect(replayed.reasoning).toBeUndefined()
})

test("OpenAI Chat Completions rejects mid-stream abort, premature EOF and finish_reason=error, and generates unique fallback tool call IDs", async () => {
  const { ctx } = world()
  let mode: "hang" | "eof" | "error" | "no_id" = "hang"
  const { url } = await mockServer((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    if (mode === "hang") {
      res.write(
        dataSse([
          {
            id: "c1",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o-mini",
            choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
          },
        ]),
      )
      return
    }
    if (mode === "eof") {
      res.end(
        dataSse([
          {
            id: "c1",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o-mini",
            choices: [{ index: 0, delta: { content: "half" }, finish_reason: null }],
          },
        ]),
      )
      return
    }
    if (mode === "error") {
      res.end(
        dataSse([
          { id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt-4o-mini", choices: [{ index: 0, delta: {}, finish_reason: "error" }] },
          "[DONE]",
        ]),
      )
      return
    }
    res.end(
      dataSse([
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-4o-mini",
          choices: [
            { index: 0, delta: { tool_calls: [{ index: 0, type: "function", function: { name: "LS", arguments: "{}" } }] }, finish_reason: "tool_calls" },
          ],
        },
        "[DONE]",
      ]),
    )
  })
  setProvider(ctx, "openai-chat", { api: "openai_chat", apiKey: "sk-test", baseUrl: url })
  modelsFor(ctx, null).agent = { provider: "openai-chat", model: "gpt-4o-mini", usd_per_mtok: TEST_PRICE }
  const llm = createLlm(ctx)

  const abort = new AbortController()
  const pending = llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi"), signal: abort.signal })
  setTimeout(() => abort.abort(), 40)
  await expect(pending).rejects.toThrow()

  mode = "eof"
  await expect(llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })).rejects.toThrow(/before finishing/)

  mode = "error"
  await expect(llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })).rejects.toThrow(/failed while streaming/)

  mode = "no_id"
  const a = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  const b = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  const idA = a.content.find((block) => block.type === "tool_use")?.id
  const idB = b.content.find((block) => block.type === "tool_use")?.id
  expect(idA).toBeTruthy()
  expect(idA).not.toBe(idB)
})

test("OpenAI Chat Completions picks model-appropriate reasoning_effort when reasoning=false and maps refusal/max_tokens", async () => {
  const { ctx } = world()
  let mode: "length" | "refusal" = "length"
  const { url, seen } = await mockServer((res) => {
    const chunk =
      mode === "length"
        ? { id: "c2", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "partial" }, finish_reason: "length" }] }
        : {
            id: "c3",
            object: "chat.completion.chunk",
            created: 1,
            model: "m",
            choices: [{ index: 0, delta: { refusal: "cannot help" }, finish_reason: "stop" }],
          }
    res.writeHead(200, { "content-type": "text/event-stream" }).end(dataSse([chunk, "[DONE]"]))
  })
  setProvider(ctx, "openai-chat", { api: "openai_chat", apiKey: "sk-test", baseUrl: url })
  const llm = createLlm(ctx)

  modelsFor(ctx, null).classifier_stage1 = { provider: "openai-chat", model: "gpt-4o-mini", reasoning: false, max_tokens: 8, usd_per_mtok: TEST_PRICE }
  const cut = await llm({ role: "classifier_stage1", workspaceId: null, system: "s", messages: msg("hi") })
  expect(cut.stopReason).toBe("max_tokens")
  expect(seen[0]!.body!.reasoning_effort).toBeUndefined()
  expect(seen[0]!.body!.max_completion_tokens).toBe(8)

  modelsFor(ctx, null).classifier_stage1 = { provider: "openai-chat", model: "gpt-5-nano", reasoning: false, max_tokens: 8, usd_per_mtok: TEST_PRICE }
  await llm({ role: "classifier_stage1", workspaceId: null, system: "s", messages: msg("hi") })
  expect(seen[1]!.body!.reasoning_effort).toBe("minimal")

  modelsFor(ctx, null).classifier_stage1 = { provider: "openai-chat", model: "o4-mini", reasoning: false, max_tokens: 8, usd_per_mtok: TEST_PRICE }
  await llm({ role: "classifier_stage1", workspaceId: null, system: "s", messages: msg("hi") })
  expect(seen[2]!.body!.reasoning_effort).toBe("low")

  mode = "refusal"
  modelsFor(ctx, null).classifier_stage1 = { provider: "openai-chat", model: "gpt-5.4", reasoning: false, max_tokens: 8, usd_per_mtok: GPT54_PRICE }
  const refused = await llm({ role: "classifier_stage1", workspaceId: null, system: "s", messages: msg("hi") })
  expect(refused.stopReason).toBe("refusal")
  expect(seen[3]!.body!.reasoning_effort).toBe("none")
})

test("OpenAI Responses API streams responses, sends store=false, preserves encrypted reasoning, clamps min output tokens and embeds images", async () => {
  const { ctx } = world()
  let callIndex = 0
  const { url, seen } = await mockServer((res) => {
    const index = callIndex++
    const completed =
      index === 0
        ? {
            id: "resp_1",
            object: "response",
            status: "completed",
            model: "gpt-5.4",
            output: [
              { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thinking" }], encrypted_content: "enc_blob_1" },
              { type: "reasoning", id: "rs_no_enc", summary: [] },
              { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Looking.", annotations: [] }] },
              { type: "function_call", id: "fc_1", call_id: "call_r1", name: "browser_screenshot", arguments: "{}" },
            ],
            usage: { input_tokens: 2000, output_tokens: 60, total_tokens: 2060, input_tokens_details: { cached_tokens: 1500, cache_write_tokens: 200 } },
          }
        : {
            id: "resp_2",
            object: "response",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            model: "gpt-5-nano",
            output: [
              {
                type: "message",
                id: "msg_2",
                role: "assistant",
                status: "incomplete",
                content: [{ type: "output_text", text: "Halfway...", annotations: [] }],
              },
            ],
            usage: { input_tokens: 2100, output_tokens: 16, total_tokens: 2116, input_tokens_details: { cached_tokens: 2000 } },
          }
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(sse([{ type: index === 0 ? "response.completed" : "response.incomplete", response: completed }]))
  })
  setProvider(ctx, "openai", { api: "openai_responses", apiKey: "sk-resp-test", baseUrl: url })
  modelsFor(ctx, null).agent = { provider: "openai", model: "gpt-5.4", effort: "medium", usd_per_mtok: GPT54_PRICE }
  modelsFor(ctx, null).classifier_stage1 = { provider: "openai", model: "gpt-5-nano", reasoning: false, max_tokens: 8, usd_per_mtok: TEST_PRICE }
  const llm = createLlm(ctx)
  const tools = [{ name: "browser_screenshot", description: "Screenshot.", inputSchema: { type: "object", properties: {} } }]

  const first = await llm({ role: "agent", workspaceId: null, system: "You are hortus.", messages: msg("take a shot"), tools, cacheKey: "hortus:agent:s_2" })
  expect(seen[0]!.path).toBe("/responses")
  expect(seen[0]!.body).toMatchObject({
    model: "gpt-5.4",
    instructions: "You are hortus.",
    store: false,
    stream: true,
    prompt_cache_key: "hortus:agent:s_2",
    reasoning: { effort: "medium" },
    include: ["reasoning.encrypted_content"],
    tools: [{ type: "function", name: "browser_screenshot", strict: false }],
  })
  expect(first.content).toEqual([
    {
      type: "opaque",
      source: "openai_responses:openai:gpt-5.4",
      data: { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thinking" }], encrypted_content: "enc_blob_1" },
    },
    { type: "text", text: "Looking." },
    { type: "tool_use", id: "call_r1", name: "browser_screenshot", input: {} },
  ])
  expect(first).toMatchObject({ stopReason: "tool_use", tokensIn: 2000, tokensOut: 60, cacheReadTokens: 1500, cacheWriteTokens: 200 })
  expect(first.usd).toBeCloseTo((300 * 1.25 + 1500 * 0.125 + 200 * (1.25 * 1.25) + 60 * 10) / 1_000_000, 10)

  // Replay to same model preserves encrypted reasoning; switching to gpt-5-nano strips incompatible opaque reasoning and uses minimal effort.
  const second = await llm({
    role: "classifier_stage1",
    workspaceId: null,
    system: "Check.",
    messages: [
      ...msg("take a shot"),
      { role: "assistant", content: first.content },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            callId: "call_r1",
            content: [
              { type: "text", text: "captured" },
              { type: "image", mimeType: "image/png", data: "QUFB" },
            ],
            isError: false,
          },
        ],
      },
    ],
  })
  expect(second.stopReason).toBe("max_tokens")
  expect(seen[1]!.body!.max_output_tokens).toBe(16)
  expect(seen[1]!.body!.reasoning).toEqual({ effort: "minimal" })
  expect(seen[1]!.body!.include).toBeUndefined()
  expect(seen[1]!.body!.input).toMatchObject([
    { role: "user", content: [{ type: "input_text", text: "take a shot" }] },
    { role: "assistant", content: [{ type: "output_text", text: "Looking." }] },
    { type: "function_call", call_id: "call_r1", name: "browser_screenshot", arguments: "{}" },
    {
      type: "function_call_output",
      call_id: "call_r1",
      output: [
        { type: "input_text", text: "captured" },
        { type: "input_image", image_url: "data:image/png;base64,QUFB", detail: "auto" },
      ],
    },
  ])
})

test("LLM clients reject HTTP redirects instead of forwarding API keys to another host", async () => {
  const { url: targetUrl, seen: targetSeen } = await mockServer(anthropicStream)
  const { llm } = await provider((res) => res.writeHead(307, { location: `${targetUrl}/v1/messages` }).end())
  await expect(llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })).rejects.toThrow(/redirect/i)
  expect(targetSeen).toEqual([])
})

test("OpenRouter caching and strict third-party OpenAI-compatible hosts send the right cache fields", async () => {
  const seen: { url: string; body: Record<string, unknown> }[] = []
  const chatChunk = dataSse([
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } },
    "[DONE]",
  ])
  const respChunk = sse([
    {
      type: "response.completed",
      response: {
        id: "r1",
        object: "response",
        status: "completed",
        model: "m",
        output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
        usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
      },
    },
  ])
  const origFetch = globalThis.fetch
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      seen.push({ url, body })
      return new Response(url.endsWith("/responses") ? respChunk : chatChunk, { status: 200, headers: { "content-type": "text/event-stream" } })
    }),
  )
  onTestFinished(() => {
    vi.stubGlobal("fetch", origFetch)
  })

  const { ctx } = world()
  setProvider(ctx, "or-chat", { api: "openai_chat", apiKey: "sk-or", baseUrl: "https://openrouter.ai/api/v1" })
  setProvider(ctx, "or-resp", { api: "openai_responses", apiKey: "sk-or", baseUrl: "https://openrouter.ai/api/v1" })
  setProvider(ctx, "thirdparty", { api: "openai_chat", apiKey: "sk-3p", baseUrl: "https://api.groq.com/openai/v1" })
  const llm = createLlm(ctx)

  // OpenRouter Chat multi-turn -> top-level cache_control + prompt_cache_key
  modelsFor(ctx, null).agent = { provider: "or-chat", model: "anthropic/claude-haiku-5.5", usd_per_mtok: HAIKU_PRICE }
  await llm({ role: "agent", workspaceId: null, system: "sys", messages: msg("hi"), cacheKey: "k1" })
  expect(seen[0]!.body.cache_control).toEqual({ type: "ephemeral" })
  expect(seen[0]!.body.prompt_cache_key).toBe("k1")

  // OpenRouter Chat classifier (explicit cache: true) -> block-level cache_control on system + past, NOT top-level or candidate
  modelsFor(ctx, null).classifier_stage1 = {
    provider: "or-chat",
    model: "anthropic/claude-haiku-5.5",
    reasoning: false,
    max_tokens: 8,
    usd_per_mtok: HAIKU_PRICE,
  }
  await llm({
    role: "classifier_stage1",
    workspaceId: null,
    system: "sys",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "past", cache: true },
          { type: "text", text: "cand" },
        ],
      },
    ],
    cacheKey: "k2",
  })
  expect(seen[1]!.body.cache_control).toBeUndefined()
  expect(seen[1]!.body.messages).toMatchObject([
    { role: "system", content: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }] },
    {
      role: "user",
      content: [
        { type: "text", text: "past", cache_control: { type: "ephemeral" } },
        { type: "text", text: "cand" },
      ],
    },
  ])

  // OpenRouter Responses multi-turn -> top-level cache_control; classifier -> omitted
  modelsFor(ctx, null).agent = { provider: "or-resp", model: "openai/gpt-5.4", usd_per_mtok: GPT54_PRICE }
  await llm({ role: "agent", workspaceId: null, system: "sys", messages: msg("hi"), cacheKey: "k3" })
  expect(seen[2]!.body.cache_control).toEqual({ type: "ephemeral" })
  expect(seen[2]!.body.prompt_cache_key).toBe("k3")

  modelsFor(ctx, null).classifier_stage1 = { provider: "or-resp", model: "openai/gpt-5.4", reasoning: false, max_tokens: 8, usd_per_mtok: GPT54_PRICE }
  await llm({
    role: "classifier_stage1",
    workspaceId: null,
    system: "sys",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "past", cache: true },
          { type: "text", text: "cand" },
        ],
      },
    ],
    cacheKey: "k4",
  })
  expect(seen[3]!.body.cache_control).toBeUndefined()

  // Strict third-party host -> neither prompt_cache_key nor cache_control
  modelsFor(ctx, null).agent = { provider: "thirdparty", model: "gpt-4o-mini", usd_per_mtok: TEST_PRICE }
  await llm({ role: "agent", workspaceId: null, system: "sys", messages: msg("hi"), cacheKey: "k5" })
  expect(seen[4]!.body.prompt_cache_key).toBeUndefined()
  expect(seen[4]!.body.cache_control).toBeUndefined()

  modelsFor(ctx, null).agent = { provider: "or-chat", model: "anthropic/claude-haiku-5.5", usd_per_mtok: HAIKU_PRICE }
  await llm({ role: "agent", workspaceId: null, system: "sys", messages: msg("hi"), cacheKey: "k6", cacheUpTo: 0 })
  expect(seen[5]!.body.cache_control).toBeUndefined()
  modelsFor(ctx, null).agent = { provider: "or-resp", model: "openai/gpt-5.4", usd_per_mtok: GPT54_PRICE }
  await llm({ role: "agent", workspaceId: null, system: "sys", messages: msg("hi"), cacheKey: "k7", cacheUpTo: 0 })
  expect(seen[6]!.body.cache_control).toBeUndefined()
})

test("a provider error surfaces with the provider's message, and a missing key says how to add one", async () => {
  const { llm, ctx } = await provider((res) =>
    res
      .writeHead(400, { "content-type": "application/json" })
      .end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "max_tokens is too large" } })),
  )
  await expect(llm({ role: "agent", workspaceId: null, system: "s", messages: msg("x") })).rejects.toThrow(/max_tokens is too large/)

  ctx.db.run("DELETE FROM llm_providers")
  await expect(llm({ role: "agent", workspaceId: null, system: "s", messages: msg("x") })).rejects.toThrow('Run "hortus provider set anthropic"')
})

test("an interrupted call stops waiting for the provider", async () => {
  const { llm } = await provider(() => {})
  const abort = new AbortController()
  const pending = llm({ role: "agent", workspaceId: null, system: "s", messages: msg("x"), signal: abort.signal })
  setTimeout(() => abort.abort(), 50)
  await expect(pending).rejects.toThrow()
  expect(abort.signal.aborted).toBe(true)
})

test("a model without a configured price needs one in the configuration before it can be used", async () => {
  const { llm, ctx, seen } = await provider(anthropicStream)
  modelsFor(ctx, null).agent = { provider: "anthropic", model: "some-future-model" }
  await expect(llm({ role: "agent", workspaceId: null, system: "s", messages: msg("x") })).rejects.toThrow(/usd_per_mtok/)
  expect(seen).toEqual([])

  modelsFor(ctx, null).agent = { provider: "anthropic", model: "some-future-model", usd_per_mtok: { input: 1, output: 2 } }
  expect((await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("x") })).usd).toBeCloseTo((450 * 1 + 50 * 2) / 1_000_000, 10)

  modelsFor(ctx, null).agent = { provider: "anthropic", model: "some-future-model", usd_per_mtok: { input: 1, output: 2, cache_read: 0.25, cache_write: 1.5 } }
  expect((await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("x") })).usd).toBeCloseTo(
    (100 * 1 + 1000 * 0.25 + 200 * 1.5 + 50 * 2) / 1_000_000,
    10,
  )

  modelsFor(ctx, null).agent = { provider: "anthropic", model: "some-future-model", usd_per_mtok: { input: 1, output: 2, cache_read: 0, cache_write: 0 } }
  expect((await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("x") })).usd).toBeCloseTo((100 * 1 + 50 * 2) / 1_000_000, 10)
})

test("custom cache_read and cache_write prices apply to OpenAI Chat and Responses calls and override built-in cache rates", async () => {
  const { ctx } = world()
  const { url } = await mockServer((res, req) => {
    if (req.path === "/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" }).end(
        dataSse([
          { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
          {
            id: "c1",
            object: "chat.completion.chunk",
            created: 1,
            model: "m",
            choices: [],
            usage: { prompt_tokens: 2000, completion_tokens: 100, total_tokens: 2100, prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 400 } },
          },
          "[DONE]",
        ]),
      )
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" }).end(
      sse([
        {
          type: "response.completed",
          response: {
            id: "r1",
            object: "response",
            status: "completed",
            model: "m",
            output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
            usage: { input_tokens: 2000, output_tokens: 100, total_tokens: 2100, input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 400 } },
          },
        },
      ]),
    )
  })
  setProvider(ctx, "oai-chat", { api: "openai_chat", apiKey: "sk-test", baseUrl: url })
  setProvider(ctx, "oai-resp", { api: "openai_responses", apiKey: "sk-test", baseUrl: url })
  const llm = createLlm(ctx)

  modelsFor(ctx, null).agent = { provider: "oai-chat", model: "gpt-5.4", usd_per_mtok: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 } }
  const chatReply = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  expect(chatReply.usd).toBeCloseTo((600 * 2 + 1000 * 0.2 + 400 * 2.5 + 100 * 10) / 1_000_000, 10)

  modelsFor(ctx, null).agent = { provider: "oai-resp", model: "gpt-5.4", usd_per_mtok: { input: 2, output: 10, cache_read: 0, cache_write: 0 } }
  const respZero = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  expect(respZero.usd).toBeCloseTo((600 * 2 + 100 * 10) / 1_000_000, 10)

  modelsFor(ctx, null).agent = { provider: "oai-chat", model: "custom/no-cache-rates", usd_per_mtok: { input: 2, output: 10 } }
  const chatDefault = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  expect(chatDefault.usd).toBeCloseTo((600 * 2 + 1000 * 0.2 + 400 * 2.5 + 100 * 10) / 1_000_000, 10)

  modelsFor(ctx, null).agent = { provider: "oai-resp", model: "gpt-5.4", usd_per_mtok: { input: 0, output: 0 } }
  const respFree = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  expect(respFree.usd).toBe(0)
})

test("provider failures from Anthropic and OpenAI are described in plain words, including mid-stream SSE errors", () => {
  const ant = (code: number | undefined, type: string, message: string) =>
    failureText(Anthropic.APIError.generate(code, { type: "error", error: { type, message } }, undefined, new Headers()))
  const oai = (code: number | undefined, message: string) => failureText(OpenAI.APIError.generate(code, { error: { message } }, undefined, new Headers()))
  expect(ant(529, "overloaded_error", "Overloaded")).toBe("the AI provider is overloaded or unavailable right now. Try again in a minute.")
  expect(ant(429, "rate_limit_error", "slow down")).toBe("the AI provider is limiting requests right now. Try again in a minute.")
  expect(ant(401, "authentication_error", "invalid x-api-key")).toBe("the AI provider refused hortus's API key. Ask a System Admin to check it.")
  expect(ant(400, "invalid_request_error", "max_tokens is too large")).toBe("max_tokens is too large")
  expect(failureText(new Anthropic.APIConnectionError({ message: "fetch failed" }))).toBe("the AI provider could not be reached. Try again in a minute.")
  expect(oai(401, "Incorrect API key")).toBe("the AI provider refused hortus's API key. Ask a System Admin to check it.")
  expect(oai(429, "rate limited")).toBe("the AI provider is limiting requests right now. Try again in a minute.")
  expect(oai(503, "unavailable")).toBe("the AI provider is overloaded or unavailable right now. Try again in a minute.")
  expect(oai(400, "model not found")).toBe("model not found")
  expect(failureText(new OpenAI.APIError(undefined, { message: "insufficient quota" }, undefined, new Headers()))).toBe("insufficient quota")
  expect(failureText(new OpenAI.APIConnectionError({ message: "ECONNREFUSED" }))).toBe("the AI provider could not be reached. Try again in a minute.")
  expect(failureText(new Error("boom"))).toBe("boom")
})

test("admin provider and model endpoints protect secrets, validate inputs, list remote models and update roles independently", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)
  const member = client(w.ctx, w.alice)

  let modelsMode: "ok" | "null" | "redirect" | "unauth" = "ok"
  const { url: modelsUrl } = await mockServer((res, req) => {
    if (modelsMode === "redirect") return void res.writeHead(302, { location: "https://evil.example/models" }).end()
    if (modelsMode === "null") return void res.writeHead(200, { "content-type": "application/json" }).end("null")
    if (modelsMode === "unauth" || req.headers.authorization !== "Bearer sk-or-key") return void res.writeHead(401).end("{}")
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: [
          { id: "openai/gpt-5.4", context_length: 400000, pricing: { prompt: "0.0000025", completion: "0.00001" } },
          { id: "custom/local-llm", context_length: 32768, pricing: { prompt: "", completion: "" } },
        ],
      }),
    )
  })
  const { url: antModelsUrl, seen: antSeen } = await mockServer((res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }] }))
  })

  expect(
    await status(member.json("POST", "/api/admin/providers", { name: "openrouter", api: "openai_responses", apiKey: "sk-or-key", baseUrl: modelsUrl })),
  ).toBe(403)
  expect(await status(member.json("DELETE", "/api/admin/providers/openrouter"))).toBe(403)
  expect(await status(member.json("GET", "/api/admin/providers/openrouter/models"))).toBe(403)
  expect(await status(member.json("PUT", "/api/admin/model-presets/default/models/agent", { provider: "anthropic", model: "claude-opus-5-5" }))).toBe(403)

  // Validation checks on baseUrl and apiKey
  expect(
    await status(
      admin.json("POST", "/api/admin/providers", {
        name: "openrouter",
        api: "openai_responses",
        apiKey: "sk-or-key",
        baseUrl: "https://user:pass@evil.example",
      }),
    ),
  ).toBe(400)
  expect(
    await status(
      admin.json("POST", "/api/admin/providers", { name: "openrouter", api: "openai_responses", apiKey: "sk-or-key", baseUrl: "https://example.com/v1?x=1" }),
    ),
  ).toBe(400)
  expect(
    await status(
      admin.json("POST", "/api/admin/providers", { name: "openrouter", api: "openai_responses", apiKey: "sk-or-key", baseUrl: "https://example.com/\tv1" }),
    ),
  ).toBe(400)
  expect(await status(admin.json("POST", "/api/admin/providers", { name: "openrouter", api: "openai_responses", apiKey: "sk-ant-…" }))).toBe(400)

  await admin.json("POST", "/api/admin/providers", { name: "openrouter", api: "openai_responses", apiKey: "sk-or-key", baseUrl: modelsUrl })
  // Duplicate POST returns 409 Conflict.
  expect(await status(admin.json("POST", "/api/admin/providers", { name: "openrouter", api: "openai_chat", apiKey: "sk-other" }))).toBe(409)
  // Changing api without changing effective endpoint keeps stored API key.
  await admin.json("PUT", "/api/admin/providers/openrouter", { api: "openai_chat", apiKey: null, baseUrl: modelsUrl })
  // Changing baseUrl without re-entering API key is refused.
  expect(await status(admin.json("PUT", "/api/admin/providers/openrouter", { api: "openai_chat", apiKey: null, baseUrl: "https://other.example/v1" }))).toBe(
    400,
  )

  // Switching default endpoint (anthropic -> openai_responses with null baseUrl) also requires re-entering API key!
  await admin.json("POST", "/api/admin/providers", { name: "anthropic", api: "anthropic", apiKey: "sk-ant-secret" })
  expect(await status(admin.json("PUT", "/api/admin/providers/anthropic", { api: "openai_responses", apiKey: null, baseUrl: null }))).toBe(400)

  // CLI key rotation without --base-url preserves existing baseUrl, and rejects whitespace-only keys.
  const cli = createCliApp(w.ctx)
  const wsRes = await cli.request("/provider", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "openrouter", apiKey: "   " }),
  })
  expect(wsRes.status).toBe(400)
  const rotRes = await cli.request("/provider", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "openrouter", apiKey: "sk-or-key" }),
  })
  expect(rotRes.status).toBe(200)
  expect(listProviders(w.ctx).find((p) => p.name === "openrouter")?.baseUrl).toBe(modelsUrl)

  // Remote models listing (empty pricing strings are NOT parsed as $0; null JSON / redirects / 401 return 502).
  const listed = await admin.json<{ models: ProviderModelOption[] }>("GET", "/api/admin/providers/openrouter/models")
  expect(listed.models).toEqual([
    { id: "custom/local-llm", contextTokens: 32768 },
    { id: "openai/gpt-5.4", contextTokens: 400000, usdPerMtok: { input: 2.5, output: 10 }, priceSource: "provider" },
  ])
  modelsMode = "null"
  expect(await status(admin.json("GET", "/api/admin/providers/openrouter/models"))).toBe(502)
  modelsMode = "redirect"
  expect(await status(admin.json("GET", "/api/admin/providers/openrouter/models"))).toBe(502)
  modelsMode = "unauth"
  expect(await status(admin.json("GET", "/api/admin/providers/openrouter/models"))).toBe(502)

  // Anthropic models listing uses x-api-key and /v1/models?limit=100.
  await admin.json("PUT", "/api/admin/providers/anthropic", { api: "anthropic", apiKey: "sk-ant-secret", baseUrl: antModelsUrl })
  const antModels = await admin.json<{ models: { id: string }[] }>("GET", "/api/admin/providers/anthropic/models")
  expect(antModels.models).toEqual([{ id: "claude-opus-5-5" }])
  expect(antSeen[0]!.path).toBe("/v1/models?limit=100")
  expect(antSeen[0]!.headers["x-api-key"]).toBe("sk-ant-secret")

  const before = (await admin.json<Snapshot>("GET", "/api/snapshot")).admin!
  expect(before.providers.find((p) => p.name === "openrouter")).toMatchObject({ name: "openrouter", kind: "llm", api: "openai_chat", baseUrl: modelsUrl })
  expect(JSON.stringify(before)).not.toContain("sk-or-key")
  expect(JSON.stringify(before)).not.toContain("sk-ant-secret")

  // Per-role update succeeds even if an unrelated role has an unpriced model in config.
  modelsFor(w.ctx, null).pi_detector = { provider: "anthropic", model: "unpriced-other-role" }
  expect(
    await status(
      admin.json("PUT", "/api/admin/model-presets/default/models/agent", {
        provider: "openrouter",
        model: "custom/local-llm",
        effort: "high",
        reasoning: true,
        maxTokens: 8192,
        contextTokens: 32768,
        usdPerMtok: null,
      }),
    ),
  ).toBe(400)

  await admin.json("PUT", "/api/admin/model-presets/default/models/agent", {
    provider: "openrouter",
    model: "custom/local-llm",
    effort: "high",
    reasoning: true,
    maxTokens: 8192,
    contextTokens: 32768,
    usdPerMtok: { input: 0, output: 0 },
  })
  expect(loadConfig(w.ctx.paths).model_presets[0]!.models.agent).toEqual({
    provider: "openrouter",
    model: "custom/local-llm",
    effort: "high",
    reasoning: true,
    max_tokens: 8192,
    context_tokens: 32768,
    usd_per_mtok: { input: 0, output: 0 },
  })

  // A provider still used by a role can't be deleted.
  expect(await status(admin.json("DELETE", "/api/admin/providers/openrouter"))).toBe(409)

  // Once switched away, deletion succeeds.
  await admin.json("PUT", "/api/admin/model-presets/default/models/agent", {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "high",
    usdPerMtok: OPUS_PRICE,
  })
  await admin.json("DELETE", "/api/admin/providers/openrouter")
  const after = (await admin.json<Snapshot>("GET", "/api/snapshot")).admin!
  expect(after.providers.map((p) => p.name)).toEqual(["anthropic"])
})

test("admin model API persists, clears and validates custom cache read/write prices and parses cache prices from remote model lists", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)
  const { url: modelsUrl } = await mockServer((res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: [
          {
            id: "openrouter/claude",
            context_length: 200000,
            pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375" },
          },
          {
            id: "openrouter/free-cache",
            pricing: { prompt: "0", completion: "0", input_cache_read: "0", input_cache_write: "-1" },
          },
          {
            id: "vercel/sonnet",
            context_window: 200000,
            pricing: { input: "0.000003", output: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375" },
          },
          {
            id: "together/per-million-ignored",
            context_length: 128000,
            pricing: { input: 0.005, output: 0.01 },
          },
          {
            id: "thirdparty/numeric-prompt-ignored",
            pricing: { prompt: 0.005, completion: 0.01 },
          },
          {
            id: "requesty/tiered",
            context_window: 200000,
            pricing: [
              { prompt_tokens_threshold: 200000, input_price: 0.000006, output_price: 0.0000225, cached_price: 0.0000006, caching_5m_price: 0.0000075 },
              {
                prompt_tokens_threshold: 0,
                input_price: 0.000003,
                output_price: 0.000015,
                cached_price: 0.0000003,
                caching_5m_price: 0.00000375,
                caching_1h_price: 0.000006,
              },
            ],
          },
          {
            id: "requesty/fallback-caching",
            pricing: [{ prompt_tokens_threshold: 0, input_price: 0.000002, output_price: 0.000008, cached_price: 0.0000002, caching_price: 0.0000025 }],
          },
          {
            id: "xai/grok",
            context_length: 256000,
            prompt_text_token_price: 20000,
            completion_text_token_price: 80000,
            cached_prompt_text_token_price: 2000,
          },
        ],
      }),
    )
  })
  await admin.json("POST", "/api/admin/providers", { name: "gateway", api: "openai_chat", apiKey: "sk-gw", baseUrl: modelsUrl })

  const listed = await admin.json<{ models: ProviderModelOption[] }>("GET", "/api/admin/providers/gateway/models")
  expect(listed.models).toEqual([
    { id: "openrouter/claude", contextTokens: 200000, usdPerMtok: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, priceSource: "provider" },
    { id: "openrouter/free-cache", usdPerMtok: { input: 0, output: 0, cacheRead: 0 }, priceSource: "provider" },
    { id: "requesty/fallback-caching", usdPerMtok: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 }, priceSource: "provider" },
    { id: "requesty/tiered", contextTokens: 200000, usdPerMtok: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, priceSource: "provider" },
    { id: "thirdparty/numeric-prompt-ignored" },
    { id: "together/per-million-ignored", contextTokens: 128000 },
    { id: "vercel/sonnet", contextTokens: 200000, usdPerMtok: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, priceSource: "provider" },
    { id: "xai/grok", contextTokens: 256000, usdPerMtok: { input: 2, output: 8, cacheRead: 0.2 }, priceSource: "provider" },
  ])

  expect(
    await status(
      admin.json("PUT", "/api/admin/model-presets/default/models/agent", {
        provider: "gateway",
        model: "custom/m",
        usdPerMtok: { input: 1, output: 2, cacheRead: -0.1 },
      }),
    ),
  ).toBe(400)
  expect(
    await status(
      admin.json("PUT", "/api/admin/model-presets/default/models/agent", {
        provider: "gateway",
        model: "custom/m",
        usdPerMtok: { input: 1, output: 2, cacheWrite: 10_001 },
      }),
    ),
  ).toBe(400)
  expect(() =>
    configSchema.parse(withLegacyModels({ models: { agent: { provider: "gateway", model: "m", usd_per_mtok: { input: 1, output: 2, cache_read: -1 } } } })),
  ).toThrow()
  expect(() =>
    configSchema.parse(withLegacyModels({ models: { agent: { provider: "gateway", model: "m", usd_per_mtok: { input: 1, output: 2, cache_write: -1 } } } })),
  ).toThrow()

  await admin.json("PUT", "/api/admin/model-presets/default/models/agent", {
    provider: "gateway",
    model: "custom/m",
    usdPerMtok: { input: 3, output: 15, cacheRead: 0, cacheWrite: 3.75 },
  })
  expect(loadConfig(w.ctx.paths).model_presets[0]!.models.agent?.usd_per_mtok).toEqual({ input: 3, output: 15, cache_read: 0, cache_write: 3.75 })
  expect((await admin.json<Snapshot>("GET", "/api/snapshot")).modelPresets[0]!.models.agent?.usdPerMtok).toEqual({
    input: 3,
    output: 15,
    cacheRead: 0,
    cacheWrite: 3.75,
  })

  await admin.json("PUT", "/api/admin/model-presets/default/models/agent", {
    provider: "gateway",
    model: "custom/m",
    usdPerMtok: { input: 3, output: 15, cacheRead: null, cacheWrite: null },
  })
  expect(loadConfig(w.ctx.paths).model_presets[0]!.models.agent?.usd_per_mtok).toEqual({ input: 3, output: 15 })
  expect((await admin.json<Snapshot>("GET", "/api/snapshot")).modelPresets[0]!.models.agent?.usdPerMtok).toEqual({ input: 3, output: 15 })
})

test("unconfigured roles and providers without an API format fail cleanly without defaulting to Anthropic", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)
  const llm = createLlm(w.ctx)

  await expect(llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })).rejects.toThrow(/No model is configured/)
  expect(() => setProvider(w.ctx, "custom-gw", { apiKey: "sk-custom" })).toThrow(/Choose an API format/)

  w.ctx.db.run(
    "INSERT INTO llm_providers (name, encrypted_config, updated) VALUES (?, ?, ?)",
    "legacy-unknown",
    sealJson(w.ctx.key, { apiKey: "sk-legacy" }),
    nowIso(),
  )
  expect(listProviders(w.ctx).find((p) => p.name === "legacy-unknown")?.api).toBeNull()
  expect(await status(admin.json("GET", "/api/admin/providers/legacy-unknown/models"))).toBe(400)

  modelsFor(w.ctx, null).agent = { provider: "legacy-unknown", model: "some-model", usd_per_mtok: TEST_PRICE }
  await expect(llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })).rejects.toThrow(/no API format configured/)
})

test("model catalog enriches pricing and context limits, keeps provider metadata first, caches fetches and ignores failures", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)

  const { url: providerUrl } = await mockServer((res, req) => {
    if (req.path.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: [{ id: "claude-sonnet-4-6", max_input_tokens: 1_000_000 }, { id: "unknown-private-model" }],
        }),
      )
      return
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: [
          { id: "models/gemini-2.5-pro", inputTokenLimit: 1_048_576 },
          { id: "gpt-5.4" },
          { id: "openai/gpt-5.4:free" },
          { id: "openai/gpt-5.4", context_length: 256_000, pricing: { prompt: "0.000009", completion: "0.000018" } },
        ],
      }),
    )
  })

  let catalogMode: "ok" | "redirect" | "error" = "ok"
  const { url: catalogUrl, seen: catalogSeen } = await mockServer((res) => {
    if (catalogMode === "redirect") return void res.writeHead(302, { location: "https://evil.example/api.json" }).end()
    if (catalogMode === "error") return void res.writeHead(500).end("boom")
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        anthropic: {
          name: "Anthropic",
          models: {
            "claude-sonnet-4-6": {
              id: "claude-sonnet-4-6",
              cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
              limit: { context: 200_000 },
            },
          },
        },
        openai: {
          name: "OpenAI",
          models: {
            "gpt-5.4": {
              id: "gpt-5.4",
              cost: { input: 2.5, output: 10, cache_read: 0.25 },
              limit: { context: 400_000 },
            },
          },
        },
        google: {
          name: "Google",
          models: {
            "gemini-2.5-pro": {
              id: "gemini-2.5-pro",
              cost: { input: 1.25, output: 10, cache_read: 0.125 },
              limit: { context: 1_000_000 },
            },
          },
        },
      }),
    )
  })

  w.ctx.modelCatalogUrl = catalogUrl
  await admin.json("POST", "/api/admin/providers", { name: "anthropic", api: "anthropic", apiKey: "sk-ant", baseUrl: providerUrl })
  await admin.json("POST", "/api/admin/providers", { name: "my-proxy", api: "openai_chat", apiKey: "sk-proxy", baseUrl: providerUrl })

  const ant = await admin.json<{ models: ProviderModelOption[] }>("GET", "/api/admin/providers/anthropic/models")
  expect(ant.models).toEqual([
    {
      id: "claude-sonnet-4-6",
      contextTokens: 1_000_000,
      usdPerMtok: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      priceSource: "catalog",
    },
    { id: "unknown-private-model" },
  ])

  const proxy = await admin.json<{ models: ProviderModelOption[] }>("GET", "/api/admin/providers/my-proxy/models")
  expect(proxy.models).toEqual([
    { id: "gpt-5.4", contextTokens: 400_000, usdPerMtok: { input: 2.5, output: 10, cacheRead: 0.25 }, priceSource: "catalog" },
    { id: "models/gemini-2.5-pro", contextTokens: 1_048_576, usdPerMtok: { input: 1.25, output: 10, cacheRead: 0.125 }, priceSource: "catalog" },
    { id: "openai/gpt-5.4", contextTokens: 256_000, usdPerMtok: { input: 9, output: 18 }, priceSource: "provider" },
    { id: "openai/gpt-5.4:free" },
  ])
  expect(catalogSeen).toHaveLength(1)

  // Redirect or error from catalog degrades gracefully without failing model listing.
  w.ctx.runtime.modelCatalog = null
  catalogMode = "redirect"
  const afterRedirect = await admin.json<{ models: ProviderModelOption[] }>("GET", "/api/admin/providers/anthropic/models")
  expect(afterRedirect.models).toEqual([{ id: "claude-sonnet-4-6", contextTokens: 1_000_000 }, { id: "unknown-private-model" }])

  w.ctx.runtime.modelCatalog = null
  catalogMode = "error"
  const afterError = await admin.json<{ models: ProviderModelOption[] }>("GET", "/api/admin/providers/anthropic/models")
  expect(afterError.models).toEqual([{ id: "claude-sonnet-4-6", contextTokens: 1_000_000 }, { id: "unknown-private-model" }])
})

test("stripOpaque removes prefix-bound signed reasoning while preserving non-prefix-bound reasoning blocks", async () => {
  const { ctx } = world()
  let mode: "deepseek" | "gemini" | "claude-or" | "openai-or" = "deepseek"
  const { url } = await mockServer((res) => {
    const toolCall = [{ index: 0, id: "call_1", type: "function", function: { name: "LS", arguments: "{}" } }]
    const delta =
      mode === "deepseek"
        ? { role: "assistant", reasoning_content: "step by step", tool_calls: toolCall }
        : mode === "gemini"
          ? {
              role: "assistant",
              reasoning_details: [{ type: "reasoning.encrypted", id: "r1", format: "google-gemini-v1", data: "thought_sig_1" }],
              tool_calls: toolCall,
            }
          : mode === "claude-or"
            ? {
                role: "assistant",
                reasoning_details: [{ type: "reasoning.text", index: 0, format: "anthropic-claude-v1", text: "hmm" }],
                tool_calls: toolCall,
              }
            : {
                role: "assistant",
                reasoning_details: [{ type: "reasoning.encrypted", id: "r2", format: "openai-responses-v1", data: "enc_1" }],
                tool_calls: toolCall,
              }
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(
        dataSse([{ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: "tool_calls" }] }, "[DONE]"]),
      )
  })
  setProvider(ctx, "gw", { api: "openai_chat", apiKey: "sk-test", baseUrl: url })
  modelsFor(ctx, null).agent = { provider: "gw", model: "m", usd_per_mtok: TEST_PRICE }
  const llm = createLlm(ctx)

  const deepseek = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  expect(deepseek.content[0]).toMatchObject({ type: "opaque", keepOnEdit: true, data: { reasoning_content: "step by step" } })

  mode = "gemini"
  const gemini = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  expect(gemini.content[0]).toMatchObject({ type: "opaque", keepOnEdit: true })

  mode = "claude-or"
  const claudeOr = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  expect(claudeOr.content[0]).toMatchObject({ type: "opaque" })
  expect((claudeOr.content[0] as { keepOnEdit?: boolean }).keepOnEdit).toBeUndefined()

  mode = "openai-or"
  const openaiOr = await llm({ role: "agent", workspaceId: null, system: "s", messages: msg("hi") })
  expect((openaiOr.content[0] as { keepOnEdit?: boolean }).keepOnEdit).toBeUndefined()

  const messages: LlmMessage[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    {
      role: "assistant",
      content: [
        deepseek.content[0]!,
        gemini.content[0]!,
        claudeOr.content[0]!,
        openaiOr.content[0]!,
        { type: "opaque", source: "anthropic:ant:claude", data: { type: "thinking", thinking: "t", signature: "s" } },
        { type: "opaque", source: "openai_responses:oai:gpt-5.4", data: { type: "reasoning", encrypted_content: "enc" } },
        { type: "text", text: "done" },
      ],
    },
  ]
  expect(stripOpaque(messages)).toBe(true)
  expect(messages[1]!.content).toEqual([deepseek.content[0], gemini.content[0], { type: "text", text: "done" }])

  // Image retirement also preserves keepOnEdit blocks while dropping prefix-bound ones.
  const imgHistory: LlmMessage[] = []
  for (let i = 0; i < 21; i++) {
    imgHistory.push({ role: "user", content: [{ type: "image", mimeType: "image/png", data: "QUFB" }] })
  }
  imgHistory.push({
    role: "assistant",
    content: [deepseek.content[0]!, claudeOr.content[0]!, { type: "text", text: "after" }],
  })
  expect(retireOldImages(imgHistory)).toBe(true)
  expect(imgHistory.at(-1)!.content).toEqual([deepseek.content[0], { type: "text", text: "after" }])
})
