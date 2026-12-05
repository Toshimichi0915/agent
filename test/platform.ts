import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"

export const API_BASE = "http://151.101.1.1"

export type PlatformRequest = { method: string; path: string; query: Record<string, string>; body: any; authorization: string | undefined }
type Reply = { status?: number; headers?: Record<string, string>; json: unknown }
type Handler = (request: PlatformRequest) => unknown

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

export const reply = (status: number, json: unknown, headers: Record<string, string> = {}): Reply => ({ status, json, headers })

export async function fakePlatform(ctx: Ctx, routes: Record<string, Handler>) {
  const requests: PlatformRequest[] = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://platform")
    const text = await readBody(req)
    const request: PlatformRequest = {
      method: req.method!,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: text ? JSON.parse(text) : undefined,
      authorization: req.headers.authorization,
    }
    requests.push(request)
    const handler = routes[`${request.method} ${request.path}`]
    const result = handler ? handler(request) : reply(404, { message: `no fake route for ${request.method} ${request.path}` })
    const { status = 200, headers = {}, json } = result !== null && typeof result === "object" && "json" in result ? (result as Reply) : { json: result }
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(json))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }
  return {
    requests,
    routes,
    calls: (key: string) => requests.filter((request) => `${request.method} ${request.path}` === key),
  }
}

export function fakeLlm(ctx: Ctx, verdict = "CLEAN") {
  const calls: LlmCall[] = []
  ctx.llm = async (call): Promise<LlmReply> => {
    calls.push(call)
    return {
      content: [{ type: "text", text: call.cacheKey === "hortus:session-title" ? "" : verdict }],
      stopReason: "end_turn",
      tokensIn: 10,
      tokensOut: 1,
      usd: 0.01,
    }
  }
  return calls
}
