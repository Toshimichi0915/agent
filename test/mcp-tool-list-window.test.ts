import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { afterEach, expect, test } from "vitest"

import { createMcpServer } from "../src/daemon/core/resources.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import { engineWorld, say } from "./engine-helpers.ts"

const WINDOW = 10_000
const estimate = (call: LlmCall) => Math.ceil(JSON.stringify({ system: call.system, messages: call.messages, tools: call.tools }).length / 4)
const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

// Each connector may list up to 512 KB of tool definitions (about 170k tokens), and several connectors add up; the
// definitions are sent with every request and compaction cannot shrink them.
test("connector tool definitions larger than the context window don't make every model call of the session fail", async () => {
  const w = engineWorld([])
  modelsFor(w.ctx, null).agent = { provider: "test", model: "test-model", context_tokens: WINDOW, usd_per_mtok: { input: 0, output: 0 } }
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") return say("CLEAN", { usd: 0 })
    if (call.role !== "agent") return say("no", { usd: 0 })
    if (estimate(call) > WINDOW) throw new Error(`400 prompt is too long: ${estimate(call)} tokens > ${WINDOW} maximum`)
    return { ...say("Done."), tokensIn: estimate(call) }
  }
  const server = createServer(async (req, res) => {
    const mcp = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } })
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: Array.from({ length: 40 }, (_, i) => ({ name: `tool${i}`, description: "Does a thing. ".repeat(100), inputSchema: { type: "object" as const } })),
    }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await mcp.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  w.ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }
  const id = createMcpServer(w.ctx, w.alice, {
    scope: `group:${w.team}`,
    name: "tracker",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    url: "http://151.101.1.1/mcp",
    headers: [],
    integrity: "TAINTED",
  })
  w.enable("mcp_server", id)
  const session = await w.start({ text: "hello", entryMode: "direct_execution", mcpServerIds: [id] })

  const events = await w.events(session)
  expect(
    events.filter((event) => event.kind === "system_notice" && String(event.text).startsWith("The model request failed")).map((event) => event.text),
  ).toEqual([])
  expect(events.at(-1)).toMatchObject({ kind: "assistant_msg", text: "Done." })
})
