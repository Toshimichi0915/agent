import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js"
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js"
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError } from "@modelcontextprotocol/sdk/types.js"
import type { Agent } from "undici"

import { ApiError } from "../errors.ts"
import { safeFetch } from "../net/http.ts"

export const CONNECT_TIMEOUT_MS = 20_000
export const CALL_TIMEOUT_MS = 120_000
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
export const MAX_TOOLS = 500
export const MAX_TOOL_LIST_BYTES = 512 * 1024
const MAX_REDIRECTS = 3

export type McpTool = { name: string; description: string; inputSchema: Record<string, unknown> }
export type McpResult = { text: string; isError: boolean; meta?: Record<string, unknown> }
export type McpTarget = { url: string; headers: Record<string, string>; dispatcher: Agent; redirects?: number }
export type McpConnection = {
  listTools(signal?: AbortSignal): Promise<McpTool[]>
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpResult>
  close(): void
}

type Session = { stop: AbortController; client: Promise<Client>; tools?: McpTool[] }

const mcpError = (message: string) => new ApiError(502, "mcp_error", message)
const connectionLost = () => mcpError("The connection to the MCP server was lost.")

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
    if (signal.aborted) abort()
  })
}

function sizeLimit(perEvent: boolean): (chunk: Uint8Array) => boolean {
  let size = 0
  let lineEmpty = true
  let afterCarriageReturn = false
  return (chunk) => {
    if (!perEvent) return (size += chunk.length) > MAX_RESPONSE_BYTES
    for (const byte of chunk) {
      const pairedLineFeed = afterCarriageReturn && byte === 10
      afterCarriageReturn = byte === 13
      if (pairedLineFeed) continue
      const lineEnd = byte === 10 || byte === 13
      size = lineEnd && lineEmpty ? 0 : size + 1
      lineEmpty = lineEnd
      if (size > MAX_RESPONSE_BYTES) return true
    }
    return false
  }
}

function limited(body: ReadableStream<Uint8Array>, perEvent: boolean, answersRequest: boolean, end: (error: ApiError) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  const exceeded = sizeLimit(perEvent)
  return new ReadableStream({
    async pull(controller) {
      const chunk = await reader.read().catch((error) => {
        if (answersRequest) end(connectionLost())
        throw error
      })
      if (chunk.done) return controller.close()
      if (!exceeded(chunk.value)) return controller.enqueue(chunk.value)
      const error = mcpError(`The MCP server sent a ${perEvent ? "stream event" : "response"} larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB.`)
      end(error)
      void reader.cancel(error).catch(() => {})
      throw error
    },
    cancel: (reason) => reader.cancel(reason),
  })
}

function limitedFetch(dispatcher: Agent, redirects: number, end: (error: ApiError) => void): FetchLike {
  return async (url, init) => {
    const response = await safeFetch(url, {
      dispatcher,
      method: init?.method,
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: typeof init?.body === "string" ? init.body : undefined,
      signal: init?.signal ?? undefined,
      redirects: { max: redirects, sameOrigin: true },
    })
    const perEvent = /^text\/event-stream/i.test(response.headers.get("content-type") ?? "")
    return new Response(response.body && limited(response.body, perEvent, init?.method === "POST", end), {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
    })
  }
}

const requestOptions = (signal: AbortSignal | undefined): RequestOptions => ({ signal: signal && AbortSignal.any([signal]), timeout: CALL_TIMEOUT_MS })

export function connectMcp(target: McpTarget): McpConnection {
  let current: Session | undefined

  function failure(error: unknown): ApiError {
    if (error instanceof ApiError) return error
    const status = error instanceof StreamableHTTPError && error.code && error.code > 0 ? ` (HTTP ${error.code})` : ""
    let reason = error instanceof Error ? error.message : String(error)
    for (const value of Object.values(target.headers)) {
      for (const secret of [value, ...value.split(/\s+/)]) if (secret.length >= 8) reason = reason.replaceAll(secret, "[redacted]")
    }
    return mcpError(`The MCP server request failed${status}: ${reason.slice(0, 500)}`)
  }

  async function handshake(stop: AbortController): Promise<Client> {
    const attempt = async (transport: Transport) => {
      const client = new Client({ name: "hortus", version: "10" })
      const close = () => void client.close().catch(() => {})
      stop.signal.addEventListener("abort", close, { once: true })
      try {
        await abortable(client.connect(transport), stop.signal)
      } catch (error) {
        close()
        throw error
      }
      client.onclose = () => stop.abort(connectionLost())
      client.onerror = (error) => {
        if (error instanceof SseError) stop.abort(connectionLost())
      }
      return client
    }
    const timer = setTimeout(() => stop.abort(mcpError("Connecting to the MCP server timed out.")), CONNECT_TIMEOUT_MS)
    try {
      const url = new URL(target.url)
      const options = {
        fetch: limitedFetch(target.dispatcher, target.redirects ?? MAX_REDIRECTS, (error) => stop.abort(error)),
        requestInit: { headers: target.headers },
        redirectPolicy: "follow" as const,
      }
      return await attempt(new StreamableHTTPClientTransport(url, options)).catch((modern) => {
        if (!(modern instanceof StreamableHTTPError && modern.code && modern.code >= 400 && modern.code < 500)) throw modern
        return attempt(new SSEClientTransport(url, options)).catch((legacy) => {
          throw legacy instanceof SseError ? modern : legacy
        })
      })
    } catch (error) {
      stop.abort(failure(error))
      throw stop.signal.reason
    } finally {
      clearTimeout(timer)
    }
  }

  function session(): Session {
    if (!current || current.stop.signal.aborted) {
      const stop = new AbortController()
      current = { stop, client: handshake(stop) }
    }
    return current
  }

  async function use<T>(signal: AbortSignal | undefined, run: (client: Client, live: Session) => Promise<T>, retry = true): Promise<T> {
    const live = session()
    try {
      return await run(await abortable(live.client, signal), live)
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      const answered = error instanceof McpError && error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout
      if (!answered) live.stop.abort(error)
      const reason = live.stop.signal.aborted ? live.stop.signal.reason : error
      if (retry && error instanceof StreamableHTTPError && error.code === 404) return use(signal, run, false)
      throw failure(reason)
    }
  }

  return {
    listTools: (signal) =>
      use(signal, async (client, live) => {
        if (live.tools) return live.tools
        const tools: McpTool[] = []
        let cursor: string | undefined
        let bytes = 0
        do {
          const page = await client.request({ method: "tools/list", params: { cursor } }, ListToolsResultSchema, requestOptions(signal))
          for (const { name, description = "", inputSchema } of page.tools) {
            bytes += Buffer.byteLength(JSON.stringify({ name, description, inputSchema }))
            if (tools.length < MAX_TOOLS && bytes <= MAX_TOOL_LIST_BYTES) tools.push({ name, description, inputSchema })
          }
          cursor = page.tools.length && tools.length < MAX_TOOLS && bytes <= MAX_TOOL_LIST_BYTES ? page.nextCursor : undefined
        } while (cursor)
        return (live.tools = tools)
      }),
    callTool: (name, args, signal) =>
      use(signal, async (client) => {
        const result = await client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, requestOptions(signal))
        const hasText = result.content.some((block) => block.type === "text")
        const text =
          !hasText && result.structuredContent
            ? JSON.stringify(result.structuredContent)
            : result.content.map((block) => (block.type === "text" ? block.text : `[${block.type} content omitted]`)).join("\n")
        return { text, isError: result.isError === true, ...(result._meta ? { meta: result._meta } : {}) }
      }),
    close: () => current?.stop.abort(mcpError("The MCP connection was closed.")),
  }
}
