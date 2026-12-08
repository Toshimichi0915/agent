import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { createLlm, setProvider } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { cannotDisableReasoning } from "../src/shared/llm.ts"
import { world } from "./helpers.ts"

const dataSse = (chunks: (object | string)[]) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("")

test("OpenAI adapters send low effort rather than none when reasoning=false on mandatory-reasoning Claude models and variant-suffixed o-series models", async () => {
  const { ctx } = world()
  const bodies: Record<string, unknown>[] = []
  const server = createServer((req, res: ServerResponse) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      bodies.push(JSON.parse(raw) as Record<string, unknown>)
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(
          dataSse([
            { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "no" }, finish_reason: "stop" }] },
            "[DONE]",
          ]),
        )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  setProvider(ctx, "openrouter", { api: "openai_chat", apiKey: "sk-or", baseUrl: url })
  const llm = createLlm(ctx)

  modelsFor(ctx, null).classifier_stage1 = {
    provider: "openrouter",
    model: "anthropic/claude-opus-5-5",
    reasoning: false,
    max_tokens: 512,
    usd_per_mtok: { input: 4, output: 20 },
  }
  await llm({ role: "classifier_stage1", workspaceId: null, system: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
  expect(bodies[0]!.reasoning_effort).toBe("low")

  expect(cannotDisableReasoning("openai/o3:nitro")).toBe(true)
  modelsFor(ctx, null).classifier_stage1 = {
    provider: "openrouter",
    model: "openai/o3:nitro",
    reasoning: false,
    max_tokens: 512,
    usd_per_mtok: { input: 2, output: 8 },
  }
  await llm({ role: "classifier_stage1", workspaceId: null, system: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
  expect(bodies[1]!.reasoning_effort).toBe("low")
})
