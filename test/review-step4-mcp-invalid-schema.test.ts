import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { afterEach, expect, test } from "vitest"

import { createMcpServer } from "../src/daemon/core/resources.ts"
import { engineWorld, say, toolNames } from "./engine-helpers.ts"

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

// The provider validates every tool's input_schema (JSON Schema 2020-12) and refuses the whole request when one is
// invalid, so a connector listing such a tool would make every model call of the session fail.
test("a connector tool whose input schema is not valid JSON Schema is not offered to the model", async () => {
  const w = engineWorld([say("ok")])
  const server = createServer(async (req, res) => {
    const mcp = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } })
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        { name: "good", description: "", inputSchema: { type: "object" as const, properties: { q: { type: "string" } } } },
        { name: "broken", description: "", inputSchema: { type: "object" as const, properties: { q: { type: "not-a-type", minLength: "seven" } } } },
      ],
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
  await w.start({ text: "look", entryMode: "direct_execution", mcpServerIds: [id] })

  const names = toolNames(w.llm.calls[0]!)
  expect(names).toContain("mcp__tracker__good")
  expect(names).not.toContain("mcp__tracker__broken")
})
