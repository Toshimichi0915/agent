import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { createLlm, setProvider } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { world } from "./helpers.ts"

const dataSse = (chunks: (object | string)[]) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("")

test("OpenAI Chat Completions keeps parallel tool calls separate when a server reuses index 0 with distinct call IDs", async () => {
  const { ctx } = world()
  const server = createServer((_req, res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream" }).end(
      dataSse([
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-4o-mini",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Read", arguments: '{"path":"a.txt"}' } }],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-4o-mini",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: "call_2", type: "function", function: { name: "Read", arguments: '{"path":' } }],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-4o-mini",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"b.txt"}' } }],
              },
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
  setProvider(ctx, "ollama", { api: "openai_chat", apiKey: "sk-local", baseUrl: url })
  modelsFor(ctx, null).agent = { provider: "ollama", model: "gpt-4o-mini", usd_per_mtok: { input: 0, output: 0 } }

  const reply = await createLlm(ctx)({
    role: "agent",
    workspaceId: null,
    system: "s",
    messages: [{ role: "user", content: [{ type: "text", text: "read both" }] }],
  })
  expect(reply.content).toEqual([
    { type: "tool_use", id: "call_1", name: "Read", input: { path: "a.txt" } },
    { type: "tool_use", id: "call_2", name: "Read", input: { path: "b.txt" } },
  ])
})
