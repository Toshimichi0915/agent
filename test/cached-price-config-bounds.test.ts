import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { configSchema, withLegacyModels } from "../src/daemon/config.ts"
import { createLlm, setProvider } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { openAiCost } from "../src/daemon/llm/types.ts"
import { world } from "./helpers.ts"

const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("")

const ANTHROPIC_ZERO_CACHE_WRITE = sse([
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "custom/huge",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
])

async function mockServer(respond: (res: ServerResponse) => void) {
  const server = createServer((_req, res) => respond(res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test("configSchema rejects usd_per_mtok prices above the 10,000 API/UI ceiling so hortusd.json cannot overflow billing into NaN", () => {
  expect(() =>
    configSchema.parse(
      withLegacyModels({
        models: { agent: { provider: "anthropic", model: "custom/m", usd_per_mtok: { input: 10_001, output: 1 } } },
      }),
    ),
  ).toThrow()

  expect(() =>
    configSchema.parse(
      withLegacyModels({
        models: { agent: { provider: "anthropic", model: "custom/m", usd_per_mtok: { input: 1, output: 1, cache_read: 10_001 } } },
      }),
    ),
  ).toThrow()

  expect(() =>
    configSchema.parse(
      withLegacyModels({
        models: { agent: { provider: "anthropic", model: "custom/m", usd_per_mtok: { input: 1, output: 1, cache_write: 10_001 } } },
      }),
    ),
  ).toThrow()

  expect(() =>
    configSchema.parse(
      withLegacyModels({
        models: { agent: { provider: "anthropic", model: "custom/m", usd_per_mtok: { input: 1.5e308, output: 1 } } },
      }),
    ),
  ).toThrow()
})

test("LLM billing never produces NaN when a huge input price is used with zero cache write tokens", async () => {
  const { ctx } = world()
  const url = await mockServer((res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(ANTHROPIC_ZERO_CACHE_WRITE))
  setProvider(ctx, "anthropic", { apiKey: "sk-test", baseUrl: url })
  modelsFor(ctx, null).agent = { provider: "anthropic", model: "custom/huge", usd_per_mtok: { input: 1.5e308, output: 1 } }
  const llm = createLlm(ctx)

  const reply = await llm({ role: "agent", workspaceId: null, system: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
  expect(Number.isNaN(reply.usd)).toBe(false)
  expect(Number.isNaN(openAiCost(10, 5, 0, 0, { input: 1.5e308, output: 1 }))).toBe(false)
})
