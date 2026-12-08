import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { createLlm, setProvider } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { engineWorld } from "./engine-helpers.ts"

const dataSse = (chunks: (object | string)[]) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("")

test("a content-filtered OpenAI Chat reply that already streamed a tool call stops without executing the tool", async () => {
  let requests = 0
  const server = createServer((_req, res: ServerResponse) => {
    requests++
    if (requests === 1) {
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
                delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "LS", arguments: '{"path": "/sec' } }] },
                finish_reason: null,
              },
            ],
          },
          { id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt-4o-mini", choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] },
          "[DONE]",
        ]),
      )
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" }).end(
      dataSse([
        {
          id: "c2",
          object: "chat.completion.chunk",
          created: 2,
          model: "gpt-4o-mini",
          choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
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

  let lsCalls = 0
  const w = engineWorld([], {
    ls: () => {
      lsCalls++
      return { entries: [], truncated: false, uploads: [] }
    },
  })
  onTestFinished(() => w.stop())

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  setProvider(w.ctx, "openai-chat", { api: "openai_chat", apiKey: "sk-test", baseUrl: url })
  modelsFor(w.ctx, null).agent = { provider: "openai-chat", model: "gpt-4o-mini", usd_per_mtok: { input: 0.15, output: 0.6 } }
  w.ctx.llm = createLlm(w.ctx)

  const id = await w.start({ text: "list files" })
  const events = await w.events(id)

  expect(lsCalls).toBe(0)
  expect(requests).toBe(1)
  expect(events.filter((e) => e.kind === "tool_call")).toEqual([])
  expect(events.some((e) => e.kind === "system_notice" && e.text === "The model declined to continue with this request.")).toBe(true)
})
