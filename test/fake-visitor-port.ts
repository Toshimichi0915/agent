import { request as httpRequest, ServerResponse, type IncomingMessage, type OutgoingHttpHeaders } from "node:http"
import { createServer as createEdgeServer } from "node:https"
import { createServer, type AddressInfo, type Socket } from "node:net"
import { pipeline } from "node:stream"
import { createSecureContext, type TLSSocket } from "node:tls"

import { readClientHello } from "../src/daemon/relay/client-hello.ts"
import type { ResetCode } from "../src/daemon/relay/frames.ts"
import type { FakeCa } from "./fake-ca.ts"
import type { FakeRelay, FakeStream } from "./fake-relay.ts"

const HELLO_MS = 5000
const LINGER_MS = 5000
const ALERTS = { internal_error: 80, unrecognized_name: 112, no_application_protocol: 120 }
const NOT_FORWARDED =
  /^(host|connection|keep-alive|proxy-connection|te|trailer|transfer-encoding|upgrade|expect|forwarded|x-forwarded-.*|x-real-ip|accept-encoding)$/
const HOP_BY_HOP = /^(connection|keep-alive|proxy-connection|te|trailer|transfer-encoding|upgrade)$/
const STATUS: Partial<Record<ResetCode, number>> = {
  ERR_ROUTE_REMOVED: 404,
  ERR_SNI_MISMATCH: 404,
  ERR_SITE_BLOCKED: 403,
  ERR_LOCAL_UNAVAILABLE: 503,
  ERR_QUOTA_EXCEEDED: 503,
}

function alert(socket: Socket, name: keyof typeof ALERTS): void {
  socket.write(Buffer.from([0x15, 3, 3, 0, 2, 2, ALERTS[name]]))
  socket.destroySoon()
}

function passThrough(socket: Socket, stream: FakeStream): void {
  let answered = false
  let linger: NodeJS.Timeout | undefined
  stream.once("data", () => (answered = true))
  stream.once("end", () => (linger = setTimeout(() => socket.destroy(), LINGER_MS)))
  stream.once("close", () => {
    if (stream.ended) return
    if (answered) socket.destroy()
    else alert(socket, "internal_error")
  })
  socket.once("close", () => {
    clearTimeout(linger)
    stream.reset()
  })
  socket.pipe(stream).pipe(socket)
}

function kept(headers: NodeJS.Dict<string[]>, dropped: RegExp): OutgoingHttpHeaders {
  const named = (headers.connection ?? []).flatMap((value) => value.toLowerCase().split(/\s*,\s*/))
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.test(name.replaceAll("_", "-")) && !named.includes(name)))
}

export class FakeVisitorPort {
  readonly port: number
  address = "203.0.113.7"
  readonly #relay: FakeRelay
  readonly #sockets = new Set<Socket>()
  readonly #close: () => void

  constructor(relay: FakeRelay, port: number, close: () => void) {
    this.#relay = relay
    this.port = port
    this.#close = close
  }

  async admit(socket: Socket, toEdge: (socket: Socket) => void): Promise<void> {
    this.#sockets.add(socket)
    socket.once("close", () => this.#sockets.delete(socket))
    socket.on("error", () => socket.destroy())
    const late = setTimeout(() => socket.destroy(), HELLO_MS)
    const hello = await readClientHello(socket)
    clearTimeout(late)
    if (!hello) return void socket.destroy()
    const route = this.#relay.routeFor(hello)
    if (route === "unrecognized_name" || route === "no_application_protocol") return alert(socket, route)
    if (route === "WEB_PUBLIC_HTTP") return toEdge(socket)
    const stream = this.#open(route, hello.name, socket)
    if (stream) passThrough(socket, stream)
    else alert(socket, "internal_error")
  }

  #open(purpose: FakeStream["prelude"]["purpose"], name: string, { remotePort }: Socket): FakeStream | null {
    try {
      return this.#relay.open({ purpose, name, address: this.address, port: remotePort })
    } catch {
      return null
    }
  }

  forward(request: IncomingMessage, response: ServerResponse): void {
    const socket = request.socket as TLSSocket & { servername: string }
    const name = socket.servername
    const answer = (status: number, headers: OutgoingHttpHeaders = {}) => {
      response.writeHead(status, { "content-length": 0, connection: "close", ...headers }).end()
    }
    const isSafe = request.method === "GET" || request.method === "HEAD"
    if (request.headers.host !== name || this.#relay.routeFor({ name, protocols: null }) !== "WEB_PUBLIC_HTTP") return answer(421)
    const domain = this.#relay.redirectFor(name)
    if (domain) return answer(isSafe ? 301 : 308, { location: `https://${domain}${request.url}`, "cache-control": "public, max-age=3600" })
    const stream = this.#open("WEB_PUBLIC_HTTP", name, socket)
    if (!stream) return answer(503, { "retry-after": "2" })

    const isUpgrade = request.method === "GET" && request.headers.upgrade?.toLowerCase() === "websocket"
    const accepts = /\bgzip\b/.test(String(request.headers["accept-encoding"])) && request.method !== "HEAD" && !request.headers.range
    const forwarded = httpRequest({
      createConnection: () => stream,
      method: request.method,
      path: request.url,
      headers: {
        host: name,
        ...kept(request.headersDistinct, NOT_FORWARDED),
        "accept-encoding": accepts ? "gzip" : "identity",
        ...(isUpgrade && { connection: "Upgrade", upgrade: "websocket" }),
      },
    })
    forwarded.on("response", (incoming) => {
      const { statusCode, headers, headersDistinct } = incoming
      const isFramed =
        "content-length" in headers || headers["transfer-encoding"] === "chunked" || request.method === "HEAD" || [204, 304].includes(statusCode!)
      if (!isFramed) this.#relay.violation(`a response to ${request.method} ${request.url} that only the end of the stream ends`)
      response.writeHead(statusCode!, { ...kept(headersDistinct, HOP_BY_HOP), ...(isUpgrade && { connection: "close" }) })
      pipeline(incoming, response, () => {})
    })
    forwarded.on("upgrade", (incoming, upstream, head) => {
      response.detachSocket(socket)
      const lines = Array.from({ length: incoming.rawHeaders.length / 2 }, (_, i) => `${incoming.rawHeaders[2 * i]}: ${incoming.rawHeaders[2 * i + 1]}\r\n`)
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("")}\r\n`)
      socket.write(head)
      pipeline(socket, upstream, socket, () => socket.destroy())
    })
    forwarded.on("error", () => {
      if (response.headersSent) return response.destroy()
      const status = STATUS[stream.resetWith!] ?? 502
      answer(status, status === 503 ? { "retry-after": "2" } : {})
    })
    if (!isUpgrade) forwarded.on("finish", () => stream.end())
    request.pipe(forwarded)
    response.on("close", () => response.writableFinished || stream.reset())
  }

  stop(): void {
    this.#close()
    for (const socket of this.#sockets) socket.destroy()
  }
}

export async function startFakeVisitorPort(relay: FakeRelay, ca: FakeCa): Promise<FakeVisitorPort> {
  const contexts = new Map<string, Promise<ReturnType<typeof createSecureContext>>>()
  const contextFor = (name: string) => {
    if (!contexts.has(name)) contexts.set(name, ca.issue(name).then(createSecureContext))
    return contexts.get(name)!
  }
  const edge = createEdgeServer({
    SNICallback: (name, done) => void contextFor(name).then((context) => done(null, context), done),
    ALPNProtocols: ["http/1.1"],
  })
  const server = createServer({ allowHalfOpen: true }, (socket) => void visitors.admit(socket, (admitted) => void edge.emit("connection", admitted)))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const visitors = new FakeVisitorPort(relay, (server.address() as AddressInfo).port, () => server.close())
  edge.on("request", (request, response) => visitors.forward(request, response))
  edge.on("upgrade", (request, socket) => {
    const response = new ServerResponse(request)
    response.assignSocket(socket as Socket)
    response.on("finish", () => socket.end())
    visitors.forward(request, response)
  })
  return visitors
}
