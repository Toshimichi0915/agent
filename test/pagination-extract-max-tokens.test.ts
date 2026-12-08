import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { getSession } from "../src/daemon/core/sessions.ts"
import { extractFromPage } from "../src/daemon/engine/web.ts"
import { createLlm, setProvider } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"

const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("")

const ANTHROPIC_OK = sse([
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
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Answer." } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
])

test("extractFromPage is not capped to 16 output tokens when pi_detector.max_tokens is set for prompt-injection checks", async () => {
  const { ctx, alice, teamWs } = world()
  const seen: Record<string, unknown>[] = []
  const server = createServer((req, res: ServerResponse) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      seen.push(JSON.parse(raw) as Record<string, unknown>)
      res.writeHead(200, { "content-type": "text/event-stream" }).end(ANTHROPIC_OK)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  setProvider(ctx, "anthropic", { api: "anthropic", apiKey: "sk-test", baseUrl: url })
  modelsFor(ctx, null).pi_detector = {
    provider: "anthropic",
    model: "claude-haiku-5-5",
    reasoning: false,
    max_tokens: 16,
    usd_per_mtok: { input: 0.1, output: 0.5 },
  }
  ctx.llm = createLlm(ctx)

  const id = addSession(ctx, teamWs, { actor: alice })
  const session = getSession(ctx, id)!
  const result = await extractFromPage(
    ctx,
    session,
    "https://example.com/docs",
    "Detailed documentation text.",
    "Summarize all endpoints",
    new AbortController().signal,
  )

  expect(result.text).toBe("Answer.")
  expect(seen).toHaveLength(1)
  expect(Number(seen[0]!.max_tokens)).toBeGreaterThanOrEqual(4096)
})

test("web_fetch prompt does not silently return a cut-off summary when the summary model hits max_tokens", async () => {
  const w = engineWorld([use(["web_fetch", { url: "http://151.101.1.1/docs", prompt: "List every endpoint" }]), say("Done.")])
  await serve(w.ctx, (_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end("GET /users\nPOST /users\nDELETE /users"))
  w.llm.extractor = () => ({
    content: [{ type: "text", text: "The endpoints are GET" }],
    stopReason: "max_tokens",
    tokensIn: 50,
    tokensOut: 16,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    usd: 0.001,
  })

  const id = await w.start({ text: "read http://151.101.1.1/docs" })
  const result = (await w.events(id)).find((e) => e.kind === "tool_result") as { output: string }
  expect(result.output).not.toBe("The endpoints are GET")
})
