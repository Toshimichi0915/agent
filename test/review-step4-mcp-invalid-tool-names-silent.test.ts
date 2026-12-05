import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { afterEach, expect, test } from "vitest"

import { createMcpServer } from "../src/daemon/core/resources.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import { engineWorld, say, toolNames } from "./engine-helpers.ts"

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

const notices = (call: LlmCall) =>
  call.messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .flatMap((b) => (b.type === "text" && b.text.startsWith("<system-notice>") ? [b.text] : []))

test("connector tools with dots or slashes in their names are offered under cleaned-up names, and one whose name is too long is reported", async () => {
  const w = engineWorld([say("I have no tracker tools.")])
  const server = createServer(async (req, res) => {
    const mcp = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } })
    const tools = ["issues.search", "issues.create", "admin/users.list", `export.${"x".repeat(60)}`].map((name) => ({
      name,
      description: "",
      inputSchema: { type: "object" as const },
    }))
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools }))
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
  await w.start({ text: "find my issues", entryMode: "direct_execution", mcpServerIds: [id] })

  const call = w.llm.calls[0]!
  expect(toolNames(call).filter((name) => name.startsWith("mcp__"))).toEqual([
    "mcp__tracker__issues_search",
    "mcp__tracker__issues_create",
    "mcp__tracker__admin_users_list",
  ])
  expect(notices(call).join("\n")).toMatch(/Connector "tracker" offers a tool whose name is too long/)
})
