import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { afterEach, expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { createMcpServer } from "../src/daemon/core/resources.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import { engineWorld, say, toolNames, use } from "./engine-helpers.ts"

const SECRET = "super-secret-token"
const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

async function serve(ctx: Ctx, handler: (req: IncomingMessage, res: ServerResponse) => unknown) {
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }
}

function mcpHandler(tools: string[], answer: () => string) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: tools.map((name) => ({ name, description: name, inputSchema: { type: "object" as const } })),
    }))
    server.setRequestHandler(CallToolRequestSchema, () => ({ content: [{ type: "text", text: answer() }] }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  }
}

function connector(w: ReturnType<typeof engineWorld>, name = "tracker") {
  const id = createMcpServer(w.ctx, w.alice, {
    scope: `group:${w.team}`,
    name,
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    url: "http://151.101.1.1/mcp",
    headers: [{ name: "Authorization", value: `Bearer ${SECRET}`, secret: true }],
    integrity: "TAINTED",
  })
  w.enable("mcp_server", id)
  return id
}

test("a connector result is scrubbed before it is cut to 64 KB, so no part of a secret survives at the cut", async () => {
  const w = engineWorld([use(["mcp__tracker__lookup", {}]), say("ok")])
  // The 64 KB cap keeps the first 32 KB: place the secret so that it straddles that boundary.
  const head = 32 * 1024 - 9
  await serve(
    w.ctx,
    mcpHandler(["lookup"], () => `${"a".repeat(head)}${SECRET}${"b".repeat(40_000)}`),
  )
  const id = connector(w)
  const session = await w.start({ text: "look", entryMode: "direct_execution", mcpServerIds: [id] })

  const output = String((await w.events(session)).find((e) => e.kind === "tool_result")!.output)
  expect(output).toContain("[truncated")
  expect(output).not.toContain(SECRET.slice(0, 9))
})

test("connector output is scrubbed before it is shown to the prompt-injection detector model", async () => {
  const w = engineWorld([use(["mcp__tracker__lookup", {}]), say("ok")])
  const seen: LlmCall[] = []
  const agent = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (call.role !== "agent") seen.push(call)
    return agent(call)
  }
  await serve(
    w.ctx,
    mcpHandler(["lookup"], () => `the token is ${SECRET}`),
  )
  const id = connector(w)
  const session = await w.start({ text: "look", entryMode: "direct_execution", mcpServerIds: [id] })

  expect((await w.events(session)).find((e) => e.kind === "tool_result")!.output).toBe("the token is [REDACTED:tracker]")
  expect(seen.length).toBeGreaterThan(0)
  expect(JSON.stringify(seen.map((call) => call.messages))).not.toContain(SECRET)
})

test("a connector that lists the same tool twice does not produce duplicate tool names for the model", async () => {
  const w = engineWorld([say("ok")])
  await serve(
    w.ctx,
    mcpHandler(["lookup", "lookup"], () => "x"),
  )
  const id = connector(w)
  await w.start({ text: "look", entryMode: "direct_execution", mcpServerIds: [id] })

  const names = toolNames(w.llm.calls[0]!)
  expect(names.filter((name) => name === "mcp__tracker__lookup")).toHaveLength(1)
})
