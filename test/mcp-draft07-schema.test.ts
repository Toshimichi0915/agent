import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { afterEach, expect, test } from "vitest"
import { z } from "zod"

import { createMcpServer } from "../src/daemon/core/resources.ts"
import { engineWorld, say, toolNames } from "./engine-helpers.ts"

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

// Servers built with the official MCP SDK's McpServer + zod publish input schemas carrying
// "$schema": "http://json-schema.org/draft-07/schema#". Ajv2020.validateSchema throws on that
// unknown meta-schema, which connectorTools treats as "could not be reached" for the whole connector.
test("a connector made with the official MCP SDK (draft-07 $schema) offers its tools", async () => {
  const w = engineWorld([say("ok")])
  const server = createServer(async (req, res) => {
    const mcp = new McpServer({ name: "fixture", version: "1" })
    mcp.registerTool("search", { description: "Search", inputSchema: { q: z.string() } }, async ({ q }) => ({ content: [{ type: "text", text: q }] }))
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
  const session = await w.start({ text: "look", entryMode: "direct_execution", mcpServerIds: [id] })

  const notices = (await w.events(session)).filter((event) => event.kind === "system_notice").map((event) => JSON.stringify(event))
  expect(notices.join("\n")).not.toContain("could not be reached")
  expect(toolNames(w.llm.calls[0]!)).toContain("mcp__tracker__search")
})
