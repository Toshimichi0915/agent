import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"
import Anthropic from "@anthropic-ai/sdk"
import { createLlm, failureText, setProvider } from "../src/daemon/llm/index.ts"
import { world } from "./helpers.ts"

type Seen = { path: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> }

const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("")

const REPLY = sse([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Listing " } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "files." } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"ls"}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 50 } },
  { type: "message_stop" },
])

async function provider(respond: (res: ServerResponse, seen: Seen) => void) {
  const { ctx } = world()
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      const request = { path: req.url ?? "", headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> }
      seen.push(request)
      respond(res, request)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  setProvider(ctx, "anthropic", { apiKey: " sk-test ", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
  return { ctx, seen, llm: createLlm(ctx) }
}

const stream = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" }).end(REPLY)

test("a model call streams from the provider, returns the assembled reply and prices it including cached tokens", async () => {
  const { llm, seen } = await provider(stream)
  const tools = [{ name: "Bash", description: "Run a command.", input_schema: { type: "object" as const, properties: { command: { type: "string" } } } }]

  const reply = await llm({ role: "agent", system: "You are helpful.", messages: [{ role: "user", content: "list the files" }], tools })

  expect(reply.content).toMatchObject([
    { type: "text", text: "Listing files." },
    { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
  ])
  expect(reply).toMatchObject({ stopReason: "tool_use", tokensIn: 1300, tokensOut: 50 })
  expect(reply.usd).toBeCloseTo(((100 + 1000 * 0.1 + 200 * 1.25) * 4 + 50 * 20) / 1_000_000, 10)
  expect(seen).toHaveLength(1)
  expect(seen[0]!.path).toBe("/v1/messages")
  expect(seen[0]!.headers.authorization ?? seen[0]!.headers["x-api-key"]).toMatch(/^(Bearer )?sk-test$/)
  expect(seen[0]!.body).toMatchObject({
    model: "claude-opus-5-5",
    stream: true,
    max_tokens: 16000,
    system: [{ type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: "list the files" }],
    tools,
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  })
})

test("the cheap safety roles ask for a short answer without extended thinking", async () => {
  const { llm, seen } = await provider(stream)
  await llm({ role: "classifier_stage1", system: "Answer yes or no.", messages: [{ role: "user", content: "x" }], maxTokens: 8 })
  expect(seen[0]!.body).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 8, thinking: { type: "disabled" }, output_config: { effort: "low" } })
  expect(seen[0]!.body.tools).toBeUndefined()
})

test("a provider error surfaces with the provider's message, and a missing key says how to add one", async () => {
  const { llm, ctx } = await provider((res) => res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "max_tokens is too large" } })))
  await expect(llm({ role: "agent", system: "s", messages: [{ role: "user", content: "x" }] })).rejects.toThrow(/max_tokens is too large/)

  ctx.db.run("DELETE FROM llm_providers")
  await expect(llm({ role: "agent", system: "s", messages: [{ role: "user", content: "x" }] })).rejects.toThrow('Run "hortus provider set anthropic".')
})

test("an interrupted call stops waiting for the provider", async () => {
  const { llm } = await provider(() => {})
  const abort = new AbortController()
  const pending = llm({ role: "agent", system: "s", messages: [{ role: "user", content: "x" }], signal: abort.signal })
  setTimeout(() => abort.abort(), 50)
  await expect(pending).rejects.toThrow()
  expect(abort.signal.aborted).toBe(true)
})

test("a model without a known price needs one in the configuration before it can be used", async () => {
  const { llm, ctx, seen } = await provider(stream)
  ctx.config.models.agent = { ...ctx.config.models.agent, model: "some-future-model" }
  await expect(llm({ role: "agent", system: "s", messages: [{ role: "user", content: "x" }] })).rejects.toThrow(/usd_per_mtok/)
  expect(seen).toEqual([])

  ctx.config.models.agent = { ...ctx.config.models.agent, usd_per_mtok: { input: 1, output: 2 } }
  expect((await llm({ role: "agent", system: "s", messages: [{ role: "user", content: "x" }] })).usd).toBeCloseTo((450 * 1 + 50 * 2) / 1_000_000, 10)
})

test("a provider failure is described in plain words with what to do next, never as raw JSON", () => {
  const failure = (status: number | undefined, type: string, message: string) => failureText(Anthropic.APIError.generate(status, { type: "error", error: { type, message } }, undefined, new Headers()))
  expect(failure(529, "overloaded_error", "Overloaded")).toBe("the AI provider is overloaded or unavailable right now. Try again in a minute.")
  expect(failure(429, "rate_limit_error", "slow down")).toBe("the AI provider is limiting requests right now. Try again in a minute.")
  expect(failure(401, "authentication_error", "invalid x-api-key")).toBe("the AI provider refused hortus's API key. Ask a System Admin to check it.")
  expect(failure(400, "invalid_request_error", "max_tokens is too large")).toBe("max_tokens is too large")
  expect(failureText(new Anthropic.APIConnectionError({ message: "fetch failed" }))).toBe("the AI provider could not be reached. Try again in a minute.")
  expect(failureText(new Error("boom"))).toBe("boom")
})
