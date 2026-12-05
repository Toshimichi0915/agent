import { randomUUID } from "node:crypto"
import { getEventListeners } from "node:events"
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js"
import { Agent } from "undici"
import { afterAll, afterEach, expect, test, vi } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { CALL_TIMEOUT_MS, CONNECT_TIMEOUT_MS, connectMcp, MAX_RESPONSE_BYTES, MAX_TOOLS, type McpConnection } from "../src/daemon/engine/mcp.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"
import { Connections, createDispatcher } from "../src/daemon/net/http.ts"

const TOKEN = "Bearer super-secret-token"
const direct = new Agent()
const cleanups: (() => void)[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) cleanup()
})
afterAll(() => direct.destroy())

function connect(url: string, headers: Record<string, string> = {}, dispatcher: Agent = direct): McpConnection {
  const connection = connectMcp({ url, headers, dispatcher })
  cleanups.push(() => connection.close())
  return connection
}

type Seen = { method: string; path: string; headers: IncomingHttpHeaders }

async function listen(handler: (req: IncomingMessage, res: ServerResponse, url: URL) => unknown) {
  const requests: Seen[] = []
  const unfinished = new Set<ServerResponse>()
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://host")
    requests.push({ method: req.method!, path: url.pathname, headers: req.headers })
    unfinished.add(res)
    res.once("close", () => unfinished.delete(res))
    const redirect = url.searchParams.get("redirect")
    if (redirect) return void res.writeHead(307, { location: redirect }).end()
    void handler(req, res, url)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanups.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${port}`
  return { port, origin, url: `${origin}/mcp`, requests, unfinished }
}

const eventually = (check: () => void) => vi.waitFor(check, { timeout: 5000 })
const via = (target: string) => `/hop?redirect=${encodeURIComponent(target)}`

type Fixture = { tools: string[]; pageSize: number; opened: number; listed: number; hanging: number; cancelled: number }

const fixture = (tools = ["echo", "fail", "mixed", "structured", "hang"], pageSize = 2): Fixture => ({
  tools,
  pageSize,
  opened: 0,
  listed: 0,
  hanging: 0,
  cancelled: 0,
})

function toolServer(state: Fixture): Server {
  const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } })
  state.opened++
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
    state.listed++
    const start = Number(params?.cursor ?? 0)
    const end = start + state.pageSize
    return {
      tools: state.tools.slice(start, end).map((name) => ({
        name,
        description: name === "hang" ? undefined : `The ${name} tool.`,
        inputSchema: { type: "object" as const, properties: { text: { type: "string" } } },
      })),
      nextCursor: end < state.tools.length ? String(end) : undefined,
    }
  })
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    switch (params.name) {
      case "echo":
        return { content: [{ type: "text", text: `echo ${String(params.arguments?.text)}` }] }
      case "fail":
        return { content: [{ type: "text", text: "the tool failed" }], isError: true }
      case "mixed":
        return {
          content: [
            { type: "text", text: "first" },
            { type: "image", data: "AAAA", mimeType: "image/png" },
            { type: "text", text: "last" },
          ],
          structuredContent: { ignored: true },
        }
      case "structured":
        return { content: [], structuredContent: { answer: 42 } }
      case "hang":
        state.hanging++
        await new Promise((resolve) => signal.addEventListener("abort", resolve))
        state.cancelled++
        return { content: [] }
      default:
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${params.name}`)
    }
  })
  return server
}

async function modernHost(state = fixture(), enableJsonResponse = false) {
  const sessions = new Map<string, StreamableHTTPServerTransport>()
  const host = await listen(async (req, res) => {
    const id = req.headers["mcp-session-id"]
    const known = typeof id === "string" ? sessions.get(id) : undefined
    if (known) return known.handleRequest(req, res)
    if (id)
      return res
        .writeHead(404, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse,
      onsessioninitialized: (session) => void sessions.set(session, transport),
    })
    await toolServer(state).connect(transport)
    await transport.handleRequest(req, res)
  })
  return { ...host, state, sessions }
}

async function legacyHost(state = fixture()) {
  const streams = new Map<string, SSEServerTransport>()
  const host = await listen((req, res, url) => {
    if (req.method === "GET" && url.pathname === "/mcp") {
      const transport = new SSEServerTransport("/messages", res)
      streams.set(transport.sessionId, transport)
      return toolServer(state).connect(transport)
    }
    const stream = streams.get(url.searchParams.get("sessionId") ?? "")
    if (req.method === "POST" && url.pathname === "/messages" && stream) return stream.handlePostMessage(req, res)
    res.writeHead(405).end()
  })
  return { ...host, state, streams }
}

async function readJson(req: IncomingMessage): Promise<any> {
  let body = ""
  for await (const chunk of req) body += chunk
  return JSON.parse(body)
}

const initialized = (message: any) => ({
  jsonrpc: "2.0",
  id: message.id,
  result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "scripted", version: "1" } },
})

async function scriptedHost(answer: (res: ServerResponse, id: number) => void) {
  return listen(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end()
    const message = await readJson(req)
    if (message.id === undefined) return res.writeHead(202).end()
    if (message.method !== "initialize") return answer(res, message.id)
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(initialized(message)))
  })
}

async function scriptedLegacyHost(opening: string, onMessage: (stream: ServerResponse, message: any) => void) {
  let stream: ServerResponse | undefined
  return listen(async (req, res, url) => {
    if (req.method === "GET") {
      stream = res
      res.writeHead(200, { "content-type": "text/event-stream" })
      return res.write(opening)
    }
    if (url.pathname !== "/messages") return res.writeHead(405).end()
    const message = await readJson(req)
    res.writeHead(202).end()
    onMessage(stream!, message)
  })
}

const endpointEvent = (endpoint: string) => `event: endpoint\ndata: ${endpoint}\n\n`
const messageEvent = (message: unknown) => `data: ${JSON.stringify(message)}\n\n`
const textResult = (id: number, text: string) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } })

function flood(res: ServerResponse, chunk = "x".repeat(64 * 1024)): Promise<number> {
  let sent = 0
  const pump = () => {
    while (!res.destroyed && res.write(chunk)) sent += chunk.length
    if (!res.destroyed) res.once("drain", pump)
  }
  pump()
  return new Promise((resolve) => res.once("close", () => resolve(sent)))
}

const posts = (requests: Seen[]) => requests.filter((request) => request.method === "POST").length

test("nothing is sent until the first call, and concurrent first calls share one handshake", async () => {
  const host = await modernHost()
  const connection = connect(host.url)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(host.requests).toEqual([])

  const [tools, echoed, again] = await Promise.all([connection.listTools(), connection.callTool("echo", { text: "hi" }), connection.listTools()])
  expect(host.state.opened).toBe(1)
  expect(tools.map((tool) => tool.name)).toEqual(["echo", "fail", "mixed", "structured", "hang"])
  expect(tools[0]).toEqual({ name: "echo", description: "The echo tool.", inputSchema: { type: "object", properties: { text: { type: "string" } } } })
  expect(tools[4]!.description).toBe("")
  expect(again).toEqual(tools)
  expect(echoed).toEqual({ text: "echo hi", isError: false })
})

test("the tool list follows pagination and is cached for the life of the connection", async () => {
  const host = await modernHost()
  const connection = connect(host.url)
  const tools = await connection.listTools()
  expect(tools).toHaveLength(5)
  expect(host.state.listed).toBe(3)
  expect(await connection.listTools()).toBe(tools)
  expect(host.state.listed).toBe(3)
})

test("the tool list stops at the cap", async () => {
  const host = await modernHost(
    fixture(
      Array.from({ length: MAX_TOOLS + 150 }, (_, index) => `tool_${index}`),
      200,
    ),
  )
  const tools = await connect(host.url).listTools()
  expect(tools).toHaveLength(MAX_TOOLS)
  expect(tools.at(-1)!.name).toBe(`tool_${MAX_TOOLS - 1}`)
  expect(host.state.listed).toBe(3)
})

test("a page without tools ends the listing even if the server offers another cursor", async () => {
  const host = await scriptedHost((res, id) =>
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [], nextCursor: "again" } })),
  )
  expect(await connect(host.url).listTools()).toEqual([])
  expect(posts(host.requests)).toBe(3)
})

test("one abort signal can serve many requests without piling up listeners", async () => {
  const warnings: Error[] = []
  const record = (warning: Error) => warnings.push(warning)
  process.on("warning", record)
  cleanups.push(() => process.off("warning", record))
  const host = await modernHost(
    fixture(
      Array.from({ length: 30 }, (_, index) => `tool_${index}`),
      1,
    ),
  )
  const connection = connect(host.url)
  const { signal } = new AbortController()
  expect(await connection.listTools(signal)).toHaveLength(30)
  for (let call = 0; call < 15; call++) await connection.callTool("echo", { text: "hi" }, signal)
  await new Promise((resolve) => setImmediate(resolve))
  expect(getEventListeners(signal, "abort")).toEqual([])
  expect(warnings).toEqual([])
})

test("plain JSON responses work as well as streamed ones", async () => {
  const host = await modernHost(fixture(), true)
  const connection = connect(host.url)
  expect(await connection.listTools()).toHaveLength(5)
  expect(await connection.callTool("echo", { text: "json" })).toEqual({ text: "echo json", isError: false })
})

test("tool results become text: placeholders for other content, JSON for structured-only results", async () => {
  const connection = connect((await modernHost()).url)
  expect(await connection.callTool("mixed", {})).toEqual({ text: "first\n[image content omitted]\nlast", isError: false })
  expect(await connection.callTool("structured", {})).toEqual({ text: '{"answer":42}', isError: false })
})

test("a failing tool is a result, a protocol error is an mcp_error, and neither drops the connection", async () => {
  const host = await modernHost()
  const connection = connect(host.url)
  expect(await connection.callTool("fail", {})).toEqual({ text: "the tool failed", isError: true })
  await expect(connection.callTool("missing", {})).rejects.toMatchObject({
    status: 502,
    code: "mcp_error",
    message: expect.stringContaining("Unknown tool: missing"),
  })
  expect(await connection.callTool("echo", { text: "still here" })).toEqual({ text: "echo still here", isError: false })
  expect(host.state.opened).toBe(1)
})

test("custom headers are sent on every request of a Streamable HTTP connection", async () => {
  const host = await modernHost()
  const connection = connect(host.url, { Authorization: TOKEN, "X-Tenant": "acme" })
  await connection.listTools()
  await connection.callTool("echo", { text: "hi" })
  await eventually(() => expect(host.requests.map((request) => request.method)).toContain("GET"))
  expect(posts(host.requests)).toBeGreaterThanOrEqual(6)
  for (const request of host.requests) expect(request.headers).toMatchObject({ authorization: TOKEN, "x-tenant": "acme" })
})

test("a server that refuses the initialize POST is used over legacy SSE, with the headers on every request", async () => {
  const host = await legacyHost()
  const connection = connect(host.url, { Authorization: TOKEN })
  expect((await connection.listTools()).map((tool) => tool.name)).toEqual(["echo", "fail", "mixed", "structured", "hang"])
  expect(await connection.callTool("echo", { text: "legacy" })).toEqual({ text: "echo legacy", isError: false })
  expect(await connection.callTool("fail", {})).toEqual({ text: "the tool failed", isError: true })
  await expect(connection.callTool("missing", {})).rejects.toMatchObject({ code: "mcp_error", message: expect.stringContaining("Unknown tool") })
  expect(host.state.opened).toBe(1)
  expect(host.requests.map((request) => `${request.method} ${request.path}`).slice(0, 3)).toEqual(["POST /mcp", "GET /mcp", "POST /messages"])
  for (const request of host.requests) expect(request.headers.authorization).toBe(TOKEN)
})

test("a server error is not retried over legacy SSE and reports the HTTP status", async () => {
  const host = await listen((_req, res) => res.writeHead(500).end("database on fire"))
  await expect(connect(host.url).listTools()).rejects.toMatchObject({ code: "mcp_error", message: expect.stringMatching(/HTTP 500.*database on fire/) })
  expect(host.requests.map((request) => request.method)).toEqual(["POST"])
})

test("when neither transport works the Streamable HTTP refusal is reported, without the header values", async () => {
  const host = await listen((req, res) => res.writeHead(401).end(`bad credentials: ${req.headers.authorization}`))
  const error = await connect(host.url, { Authorization: TOKEN })
    .listTools()
    .catch((caught) => caught)
  expect(error).toMatchObject({ code: "mcp_error", message: expect.stringContaining("HTTP 401") })
  expect(error.message).toContain("bad credentials: [redacted]")
  expect(error.message).not.toContain("super-secret-token")
  expect(host.requests.map((request) => request.method)).toEqual(["POST", "GET"])
})

test("close() is safe at any time and the next call reconnects with a fresh tool list", async () => {
  const host = await modernHost()
  const connection = connect(host.url)
  connection.close()
  const tools = await connection.listTools()
  connection.close()
  connection.close()
  expect(await connection.callTool("echo", { text: "again" })).toEqual({ text: "echo again", isError: false })
  expect(host.state.opened).toBe(2)
  expect(await connection.listTools()).toEqual(tools)
  expect(host.state.listed).toBe(6)
})

test("close() during the handshake rejects the waiting call and leaves the connection usable", async () => {
  let release = () => {}
  const state = fixture()
  const sessions = new Map<string, StreamableHTTPServerTransport>()
  const host = await listen(async (req, res) => {
    const known = sessions.get(String(req.headers["mcp-session-id"]))
    if (known) return known.handleRequest(req, res)
    if (state.opened === 0) await new Promise<void>((resolve) => ((release = resolve), state.opened++))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (session) => void sessions.set(session, transport),
    })
    await toolServer(state).connect(transport)
    await transport.handleRequest(req, res)
  })
  const connection = connect(host.url)
  const pending = connection.listTools()
  await eventually(() => expect(host.requests).toHaveLength(1))
  connection.close()
  await expect(pending).rejects.toMatchObject({ code: "mcp_error", message: "The MCP connection was closed." })
  release()
  expect(await connection.listTools()).toHaveLength(5)
})

test("a session the server forgot is re-established within the same call", async () => {
  const host = await modernHost()
  const connection = connect(host.url)
  await connection.listTools()
  host.sessions.clear()
  expect(await connection.callTool("echo", { text: "back" })).toEqual({ text: "echo back", isError: false })
  expect(host.state.opened).toBe(2)
  await connection.listTools()
  expect(host.state.listed).toBe(6)
})

test("when the server forgets the session, a call already in flight fails instead of being sent twice", async () => {
  const host = await modernHost()
  const connection = connect(host.url)
  const hanging = expect(connection.callTool("hang", {})).rejects.toMatchObject({
    code: "mcp_error",
    message: expect.stringMatching(/HTTP 404.*Session not found/),
  })
  await eventually(() => expect(host.state.hanging).toBe(1))
  host.sessions.clear()
  expect(await connection.callTool("echo", { text: "new session" })).toEqual({ text: "echo new session", isError: false })
  await hanging
  expect(host.state.hanging).toBe(1)
})

test("a server that keeps answering 404 fails the call after one reconnect", async () => {
  const host = await scriptedHost((res) => res.writeHead(404).end("gone"))
  await expect(connect(host.url).callTool("echo", {})).rejects.toMatchObject({ code: "mcp_error", message: expect.stringMatching(/HTTP 404.*gone/) })
  expect(host.requests.filter((request) => request.method === "POST")).toHaveLength(6)
})

test("losing the legacy event stream fails the call in flight and the next call reconnects", async () => {
  const host = await legacyHost()
  const connection = connect(host.url)
  const hanging = connection.callTool("hang", {})
  await eventually(() => expect(host.state.hanging).toBe(1))
  for (const stream of host.streams.values()) void stream.close()
  await expect(hanging).rejects.toMatchObject({ code: "mcp_error", message: "The connection to the MCP server was lost." })
  expect(await connection.callTool("echo", { text: "back" })).toEqual({ text: "echo back", isError: false })
  expect(host.state.opened).toBe(2)
})

test("a response stream that breaks mid-call fails the call at once and the next call reconnects", async () => {
  let calls = 0
  const host = await scriptedHost((res, id) => {
    if (calls++ > 0) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(textResult(id, "recovered")))
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(": working\n\n")
    setTimeout(() => res.destroy(), 20)
  })
  const connection = connect(host.url)
  await expect(connection.callTool("echo", {})).rejects.toMatchObject({ code: "mcp_error", message: "The connection to the MCP server was lost." })
  expect(await connection.callTool("echo", {})).toEqual({ text: "recovered", isError: false })
})

test("aborting a call rejects with the abort reason, cancels it on the server and keeps the connection", async () => {
  const host = await modernHost()
  const connection = connect(host.url)
  const abort = new AbortController()
  const hanging = connection.callTool("hang", {}, abort.signal)
  await eventually(() => expect(host.state.hanging).toBe(1))
  const reason = new Error("the user pressed stop")
  abort.abort(reason)
  await expect(hanging).rejects.toBe(reason)
  await eventually(() => expect(host.state.cancelled).toBe(1))
  await expect(connection.listTools(abort.signal)).rejects.toBe(reason)
  expect(await connection.callTool("echo", { text: "after" })).toEqual({ text: "echo after", isError: false })
  expect(host.state.opened).toBe(1)
})

test("a call can be aborted while the connection is still being established", async () => {
  const host = await listen(() => {})
  const connection = connect(host.url)
  const abort = new AbortController()
  const pending = connection.listTools(abort.signal)
  await eventually(() => expect(host.requests).toHaveLength(1))
  abort.abort(new Error("changed my mind"))
  await expect(pending).rejects.toThrow("changed my mind")
})

test("close() rejects calls in flight at once and the next call reconnects", async () => {
  for (const host of [await modernHost(), await legacyHost()]) {
    const connection = connect(host.url)
    const hanging = [connection.callTool("hang", {}), connection.callTool("hang", {})]
    await eventually(() => expect(host.state.hanging).toBe(2))
    expect(host.unfinished.size).toBeGreaterThan(0)
    connection.close()
    for (const call of hanging) await expect(call).rejects.toMatchObject({ status: 502, code: "mcp_error", message: "The MCP connection was closed." })
    await eventually(() => expect(host.unfinished.size).toBe(0))
    expect(await connection.callTool("echo", { text: "reopened" })).toEqual({ text: "echo reopened", isError: false })
    expect(host.state.opened).toBe(2)
  }
})

test("a handshake that gets no answer times out", async () => {
  const host = await listen(() => {})
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  let outcome: unknown
  void connect(host.url)
    .listTools()
    .catch((error) => (outcome = error))
  await eventually(() => expect(host.requests).toHaveLength(1))
  await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1000)
  expect(outcome).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1000)
  expect(outcome).toMatchObject({ code: "mcp_error", message: "Connecting to the MCP server timed out." })
  await eventually(() => expect(host.unfinished.size).toBe(0))
})

test("a call that gets no answer times out and the next call reconnects", async () => {
  const host = await modernHost()
  const connection = connect(host.url)
  await connection.listTools()
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  let outcome: unknown
  void connection.callTool("hang", {}).catch((error) => (outcome = error))
  await eventually(() => expect(host.state.hanging).toBe(1))
  await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS - 1000)
  expect(outcome).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1000)
  expect(outcome).toMatchObject({ code: "mcp_error", message: expect.stringContaining("Request timed out") })
  vi.useRealTimers()
  expect(await connection.callTool("echo", { text: "next" })).toEqual({ text: "echo next", isError: false })
  expect(host.state.opened).toBe(2)
})

test("up to three same-origin redirects are followed on every request", async () => {
  const host = await modernHost()
  const connection = connect(host.origin + via(via(via("/mcp"))), { Authorization: TOKEN })
  expect(await connection.callTool("echo", { text: "moved" })).toEqual({ text: "echo moved", isError: false })
  for (const request of host.requests) expect(request.headers.authorization).toBe(TOKEN)
})

test("a fourth redirect is refused", async () => {
  const host = await modernHost()
  await expect(connect(host.origin + via(via(via(via("/mcp"))))).listTools()).rejects.toMatchObject({ code: "too_many_redirects" })
  expect(host.state.opened).toBe(0)
})

test("a redirect to another origin is refused and nothing is sent there", async () => {
  const host = await modernHost()
  const other = await modernHost()
  for (const target of [other.url, host.url.replace("127.0.0.1", "localhost"), host.url.replace("http:", "https:")]) {
    await expect(connect(host.origin + via(target), { Authorization: TOKEN }).listTools()).rejects.toMatchObject({ status: 502, code: "cross_origin_redirect" })
  }
  expect(other.requests).toEqual([])
  expect(host.state.opened).toBe(0)
})

test("a legacy endpoint on another origin is refused and nothing is sent there", async () => {
  const other = await legacyHost()
  const host = await scriptedLegacyHost(endpointEvent(`${other.origin}/messages`), () => {})
  await expect(connect(host.url, { Authorization: TOKEN }).listTools()).rejects.toMatchObject({
    code: "mcp_error",
    message: expect.stringContaining("Endpoint origin does not match"),
  })
  expect(other.requests).toEqual([])
})

test("a legacy server that later moves its endpoint to another origin is dropped, and the next call reconnects", async () => {
  const other = await legacyHost()
  const streams = new Set<ServerResponse>()
  const host = await scriptedLegacyHost(endpointEvent("/messages"), (stream, message) => {
    streams.add(stream)
    if (message.method === "initialize") stream.write(messageEvent(initialized(message)))
    if (message.method === "tools/call") stream.write(messageEvent(textResult(message.id, "answered")))
  })
  const connection = connect(host.url, { Authorization: TOKEN })
  expect(await connection.callTool("echo", {})).toEqual({ text: "answered", isError: false })
  for (const stream of streams) stream.write(endpointEvent(`${other.origin}/messages`))
  await eventually(() => expect(host.unfinished.size).toBe(0))
  expect(await connection.callTool("echo", {})).toEqual({ text: "answered", isError: false })
  expect(streams.size).toBe(2)
  expect(other.requests).toEqual([])
})

test("close() ends a legacy handshake that never names its endpoint", async () => {
  const host = await scriptedLegacyHost(": waiting\n\n", () => {})
  const connection = connect(host.url)
  const pending = connection.listTools()
  await eventually(() => expect(host.requests.map((request) => request.method)).toEqual(["POST", "GET"]))
  connection.close()
  await expect(pending).rejects.toMatchObject({ code: "mcp_error", message: "The MCP connection was closed." })
  await eventually(() => expect(host.unfinished.size).toBe(0))
})

test("a JSON response larger than 4 MB is refused without reading the rest", async () => {
  let flooded: Promise<number> | undefined
  const host = await scriptedHost((res, id) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.write(`{"jsonrpc":"2.0","id":${id},"result":{"content":[{"type":"text","text":"`)
    flooded = flood(res)
  })
  const connection = connect(host.url)
  await expect(connection.callTool("big", {})).rejects.toMatchObject({
    status: 502,
    code: "mcp_error",
    message: "The MCP server sent a response larger than 4 MB.",
  })
  expect(await flooded).toBeLessThan(8 * MAX_RESPONSE_BYTES)
})

test("an error body larger than 4 MB is refused without reading the rest", async () => {
  let flooded: Promise<number> | undefined
  const host = await listen((_req, res) => {
    res.writeHead(500)
    flooded = flood(res)
  })
  await expect(connect(host.url).listTools()).rejects.toMatchObject({ code: "mcp_error", message: "The MCP server sent a response larger than 4 MB." })
  expect(await flooded).toBeLessThan(8 * MAX_RESPONSE_BYTES)
})

test("a stream event larger than 4 MB is refused without reading the rest", async () => {
  let flooded: Promise<number> | undefined
  const host = await scriptedHost((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write("event: message\ndata: ")
    flooded = flood(res)
  })
  const connection = connect(host.url)
  await expect(connection.callTool("big", {})).rejects.toMatchObject({ code: "mcp_error", message: "The MCP server sent a stream event larger than 4 MB." })
  expect(await flooded).toBeLessThan(8 * MAX_RESPONSE_BYTES)
})

test("a legacy stream event larger than 4 MB is refused without reading the rest", async () => {
  let flooded: Promise<number> | undefined
  const host = await scriptedLegacyHost(endpointEvent("/messages"), (stream) => {
    stream.write("data: ")
    flooded = flood(stream)
  })
  await expect(connect(host.url).listTools()).rejects.toMatchObject({ code: "mcp_error", message: "The MCP server sent a stream event larger than 4 MB." })
  expect(await flooded).toBeLessThan(8 * MAX_RESPONSE_BYTES)
})

test("a stream event of many lines is measured as a whole, whatever the line endings", async () => {
  for (const end of ["\n", "\r\n", "\r"]) {
    let flooded: Promise<number> | undefined
    const host = await scriptedHost((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      flooded = flood(res, `data: ${"x".repeat(64 * 1024)}${end}`)
    })
    await expect(connect(host.url).callTool("big", {})).rejects.toMatchObject({
      code: "mcp_error",
      message: "The MCP server sent a stream event larger than 4 MB.",
    })
    expect(await flooded).toBeLessThan(8 * MAX_RESPONSE_BYTES)
  }
})

test("the size cap applies to each stream event rather than the stream, whatever the line endings", async () => {
  const megabyte = "x".repeat(1024 * 1024)
  for (const end of ["\n", "\r\n", "\r"]) {
    const host = await scriptedHost((res, id) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      for (let event = 0; event < 6; event++) res.write(`event: noise${end}data: ${megabyte}${end}${end}`)
      res.end(messageEvent(textResult(id, "small")))
    })
    expect(await connect(host.url).callTool("chatty", {})).toEqual({ text: "small", isError: false })
  }
})

function policyDispatcher(connections: Connections, blocked: () => boolean, port: number): Agent {
  const network = configSchema.parse({}).network
  const dispatcher = createDispatcher({
    policy: () => buildPolicy(network, new Set(blocked() ? ["151.101.1.1"] : []), { allow: "global" }),
    connections,
    route: () => ({ host: "127.0.0.1", port }),
  })
  cleanups.push(() => void dispatcher.destroy())
  return dispatcher
}

test("blocked egress surfaces as egress_blocked before anything is sent", async () => {
  const host = await modernHost()
  const dispatcher = policyDispatcher(new Connections(), () => false, host.port)
  await expect(connect(host.url, { Authorization: TOKEN }, dispatcher).listTools()).rejects.toMatchObject({ status: 502, code: "egress_blocked" })
  await expect(connect("http://169.254.169.254/mcp", {}, dispatcher).callTool("echo", {})).rejects.toMatchObject({ code: "egress_blocked" })
  expect(host.requests).toEqual([])
})

test("an egress policy change resets the connection: the call in flight fails and later calls are blocked", async () => {
  const host = await modernHost()
  const connections = new Connections()
  let blocked = false
  const connection = connect(
    "http://151.101.1.1/mcp",
    {},
    policyDispatcher(connections, () => blocked, host.port),
  )
  expect(await connection.callTool("echo", { text: "allowed" })).toEqual({ text: "echo allowed", isError: false })
  const hanging = connection.callTool("hang", {})
  await eventually(() => expect(host.state.hanging).toBe(1))
  blocked = true
  connections.reevaluate()
  await expect(hanging).rejects.toMatchObject({ code: "mcp_error", message: "The connection to the MCP server was lost." })
  await expect(connection.callTool("echo", {})).rejects.toMatchObject({ code: "egress_blocked" })
  blocked = false
  expect(await connection.callTool("echo", { text: "allowed again" })).toEqual({ text: "echo allowed again", isError: false })
})

test("an unusable URL is reported without any request", async () => {
  await expect(connect("ftp://example.com/mcp").listTools()).rejects.toMatchObject({ code: "invalid_url" })
  await expect(connect("not a url").listTools()).rejects.toMatchObject({ code: "mcp_error" })
})
