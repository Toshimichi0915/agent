import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { createLlm, setProvider } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { world } from "./helpers.ts"

const dataSse = (chunks: (object | string)[]) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("")

test("OpenAI Chat Completions preserves accumulated reasoning_details text when later chunks send null fields", async () => {
  const { ctx } = world()
  const server = createServer((_req, res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream" }).end(
      dataSse([
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "anthropic/claude-opus-5-5",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", reasoning_details: [{ type: "reasoning.text", index: 0, id: "rs_1", text: "Let me ", signature: null }] },
              finish_reason: null,
            },
          ],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "anthropic/claude-opus-5-5",
          choices: [
            {
              index: 0,
              delta: { reasoning_details: [{ type: "reasoning.text", index: 0, id: "rs_1", text: "check.", signature: null }] },
              finish_reason: null,
            },
          ],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "anthropic/claude-opus-5-5",
          choices: [
            {
              index: 0,
              delta: { reasoning_details: [{ type: "reasoning.text", index: 0, id: "rs_1", text: null, signature: "sig_1" }] },
              finish_reason: null,
            },
          ],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "anthropic/claude-opus-5-5",
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "LS", arguments: "{}" } }] },
              finish_reason: "tool_calls",
            },
          ],
        },
        "[DONE]",
      ]),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  setProvider(ctx, "openrouter", { api: "openai_chat", apiKey: "sk-or", baseUrl: url })
  modelsFor(ctx, null).agent = { provider: "openrouter", model: "anthropic/claude-opus-5-5", usd_per_mtok: { input: 4, output: 20 } }

  const reply = await createLlm(ctx)({ role: "agent", workspaceId: null, system: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
  expect(reply.content[0]).toEqual({
    type: "opaque",
    source: "openai_chat:openrouter:anthropic/claude-opus-5-5",
    data: { reasoning_details: [{ type: "reasoning.text", index: 0, id: "rs_1", text: "Let me check.", signature: "sig_1" }] },
  })
})
