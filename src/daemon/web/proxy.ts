import {
  request as httpRequest,
  STATUS_CODES,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http"
import type { Socket } from "node:net"
import { Duplex } from "node:stream"
import { RateLimiterMemory } from "rate-limiter-flexible"

import { AUTH_PREFIX, SUBDOMAIN_RE, validReturnTo } from "../../shared/web.ts"
import type { Ctx } from "../context.ts"
import { getWorkspace } from "../core/acl.ts"
import { clientAddress, ipKey } from "../core/auth.ts"
import type { WebSiteRow } from "../db/rows.ts"
import type { MuxChannel } from "../ssh/mux.ts"
import { consumeTicket, openSiteCookie, originOf, RESERVED_COOKIES, sealSiteCookie, siteCookie, siteCookieName, siteViewer } from "./auth.ts"
import { closeWebStreams, MAX_STREAMS, webVmOf, type WebStream } from "./sandbox.ts"

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
}
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "http2-settings"])
const FORWARDING = new Set(["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-forwarded-port", "forwarded", "x-real-ip"])
const MB = 1024 * 1024

type Route = { kind: "console" } | { kind: "site"; subdomain: string } | { kind: "unknown" } | { kind: "bad" }
type Visitor = { userId: string | null; sessionHash: string | null; ip: string; staleCookie: boolean }
type Refusal = { status: number; text: string; headers?: OutgoingHttpHeaders }
type Slot = { stream: WebStream; release(): void }

const HOST_RE = /^([a-z0-9-]+(\.[a-z0-9-]+)*\.?|\[[0-9a-f:.]+\])(:\d{1,5})?$/
const RETRY = { "retry-after": "2" }

export function routeHost(ctx: Ctx, host: string | undefined): Route {
  const base = ctx.config.web.base_domain
  if (!base) return { kind: "console" }
  const raw = (host ?? "").toLowerCase()
  if (!HOST_RE.test(raw)) return { kind: "bad" }
  const console = new URL(ctx.config.console.base_url)
  const defaultPort = console.protocol === "https:" ? "443" : "80"
  const canonical = raw.endsWith(`:${defaultPort}`) ? raw.slice(0, -defaultPort.length - 1) : raw
  if (canonical === console.host) return { kind: "console" }
  const suffix = `.${base}${console.port ? `:${console.port}` : ""}`
  if (!canonical.endsWith(suffix)) return { kind: "unknown" }
  const subdomain = canonical.slice(0, -suffix.length)
  return SUBDOMAIN_RE.test(subdomain) ? { kind: "site", subdomain } : { kind: "unknown" }
}

function routeOf(ctx: Ctx, req: IncomingMessage): Route {
  if (!ctx.config.web.base_domain) return { kind: "console" }
  const hosts = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i]!.toLowerCase() === "host").length
  return hosts === 1 ? routeHost(ctx, req.headers.host) : { kind: "bad" }
}

function plainHeaders(status: number, extra: OutgoingHttpHeaders = {}): OutgoingHttpHeaders {
  return { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", ...(status >= 400 ? { connection: "close" } : {}), ...extra }
}

export function answer(res: ServerResponse, status: number, text: string, extra: OutgoingHttpHeaders = {}): void {
  if (res.headersSent) return void res.destroy()
  res.writeHead(status, plainHeaders(status, extra)).end(text ? `${text}\n` : "")
}

function answerRaw(socket: Duplex, status: number, text: string, extra: OutgoingHttpHeaders = {}): void {
  const headers = { ...plainHeaders(status, extra), connection: "close", "content-length": Buffer.byteLength(`${text}\n`) }
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Error"}\r\n${lines.join("\r\n")}\r\n\r\n${text}\n`)
}

const SAY = {
  badHost: "This request has a missing or malformed Host header. Check the address and try again.",
  unknownHost: "This address is not served here. Check the address and try again.",
  noSite: "There is no web app at this address, or it is turned off.",
  starting: "This app is starting. The page will work again in a few seconds.",
  stopped: "This app is not running right now. Ask a Workspace Admin to start its web sandbox.",
  notListening: "This app is not accepting connections right now. Try again in a moment.",
  signIn: "Sign in to hortus to open this app.",
  crossSite: "This request came from another site, so it was refused.",
  busy: "This app has too many open connections. Try again in a moment.",
  slowDown: "Too many requests. Wait a moment and try again.",
  tooLarge: (mb: number) => `The request is too large. This app accepts at most ${mb} MB per request.`,
  badGateway: "The app did not answer properly. Try again in a moment.",
  timeout: "The app took too long to answer. Try again in a moment.",
  badUpgrade: "This WebSocket request is malformed, so it was refused. Reload the page and try again.",
  openInBrowser: "Open this sign-in link in your browser.",
  usePost: "Sign out with the app's sign-out button.",
}

function readCookie(headers: IncomingHttpHeaders, name: string): string | undefined {
  for (const part of (headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=")
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }
  return undefined
}

function upstreamCookies(header: string | undefined): string | undefined {
  if (!header) return undefined
  const kept = header
    .split(";")
    .map((part) => part.trim())
    .filter(
      (part) =>
        part &&
        !RESERVED_COOKIES.has(
          part
            .slice(0, part.includes("=") ? part.indexOf("=") : undefined)
            .trim()
            .toLowerCase(),
        ),
    )
  return kept.length ? kept.join("; ") : undefined
}

function downstreamCookie(value: string): string | null {
  const [pair, ...attributes] = value.split(";")
  const at = pair!.indexOf("=")
  if (at < 0) return null
  const name = pair!.slice(0, at).trim()
  if (!name || RESERVED_COOKIES.has(name.toLowerCase())) return null
  return [pair, ...attributes.filter((attribute) => attribute.trim().split("=")[0]!.trim().toLowerCase() !== "domain")].join(";")
}

function responseHeaders(upstream: IncomingMessage, keep: (name: string) => boolean = (name) => !HOP_BY_HOP.has(name)): [string, string][] {
  const out: [string, string][] = []
  for (let i = 0; i < upstream.rawHeaders.length; i += 2) {
    const name = upstream.rawHeaders[i]!
    const lower = name.toLowerCase()
    if (!keep(lower)) continue
    const value = lower === "set-cookie" ? downstreamCookie(upstream.rawHeaders[i + 1]!) : upstream.rawHeaders[i + 1]!
    if (value !== null) out.push([name, value])
  }
  return out
}

export class ChannelSocket extends Duplex {
  private readonly channel: MuxChannel
  private owed = 0
  private writeDone: ((error?: Error | null) => void) | null = null

  constructor(channel: MuxChannel) {
    super({ allowHalfOpen: true })
    this.channel = channel
    channel.onDrain = () => {
      const done = this.writeDone
      this.writeDone = null
      done?.()
    }
    channel.attach({
      data: (chunk) => {
        if (this.push(chunk)) channel.consumed(chunk.length)
        else this.owed += chunk.length
      },
      eof: () => this.push(null),
      exit: () => {},
      close: () => {
        this.push(null)
        this.destroy()
      },
    })
  }

  override _read(): void {
    if (!this.owed) return
    const owed = this.owed
    this.owed = 0
    this.channel.consumed(owed)
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    if (this.channel.send(chunk)) done()
    else this.writeDone = done
  }

  override _final(done: () => void): void {
    this.channel.eof()
    done()
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    this.channel.close()
    this.writeDone?.(error ?? new Error("closed"))
    this.writeDone = null
    done(error)
  }

  destroySoon(): void {
    if (this.writable) this.end()
    if (this.writableFinished) this.destroy()
    else this.once("finish", () => this.destroy())
  }

  setTimeout(): this {
    return this
  }
  setNoDelay(): this {
    return this
  }
  setKeepAlive(): this {
    return this
  }
}

export function createWebProxy(ctx: Ctx) {
  const web = ctx.config.web
  const limiter = new RateLimiterMemory({ points: Math.max(1, Math.ceil(web.public_rate_limit_rpm / 5)), duration: 12 })

  const siteHost = (site: WebSiteRow) => new URL(originOf(ctx, site)).host
  const consoleUrl = (path: string) => `${ctx.config.console.base_url.replace(/\/$/, "")}${path}`

  function enabledSiteAt(subdomain: string): WebSiteRow | null {
    const site = ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE subdomain = ?", subdomain)
    return site && site.enabled && getWorkspace(ctx, site.workspace_id) ? site : null
  }

  function visitorOf(site: WebSiteRow, req: IncomingMessage): { visitor: Visitor; signedIn: boolean } {
    const ip = clientAddress(ctx, req.socket.remoteAddress, req.headers["x-forwarded-for"] as string | undefined)
    if (site.visibility === "public") return { visitor: { userId: null, sessionHash: null, ip, staleCookie: false }, signedIn: true }
    const cookie = readCookie(req.headers, siteCookieName(ctx))
    const sessionHash = cookie ? openSiteCookie(ctx, cookie, site.id) : null
    const user = sessionHash ? siteViewer(ctx, sessionHash, site) : null
    return { visitor: { userId: user?.id ?? null, sessionHash: user ? sessionHash : null, ip, staleCookie: !!cookie && !user }, signedIn: !!user }
  }

  function crossSite(site: WebSiteRow, req: IncomingMessage): boolean {
    const origin = req.headers.origin
    if (origin !== undefined) return origin !== originOf(ctx, site)
    const fetchSite = req.headers["sec-fetch-site"]
    return fetchSite === "same-site" || fetchSite === "cross-site"
  }

  function reserve(site: WebSiteRow, visitor: Visitor): Refusal | Slot {
    const streams = [...ctx.runtime.webStreams].filter((stream) => stream.siteId === site.id)
    if (site.visibility === "public" && streams.filter((stream) => ipKey(stream.ip) === ipKey(visitor.ip)).length >= web.public_max_conns_per_ip) {
      return { status: 429, text: SAY.busy, headers: RETRY }
    }
    if (streams.length >= web.max_conns_per_site) return { status: 503, text: SAY.busy, headers: RETRY }
    let lifetime: NodeJS.Timeout | undefined
    const release = () => {
      clearTimeout(lifetime)
      ctx.runtime.webStreams.delete(stream)
    }
    const stream: WebStream = {
      workspaceId: site.workspace_id,
      siteId: site.id,
      userId: visitor.userId,
      sessionHash: visitor.sessionHash,
      ip: visitor.ip,
      port: site.port,
      subdomain: site.subdomain,
      visibility: site.visibility,
      close: release,
    }
    ctx.runtime.webStreams.add(stream)
    if (site.visibility === "public") {
      lifetime = setTimeout(() => closeWebStreams(ctx, (other) => other === stream), web.public_max_stream_min * 60_000)
      lifetime.unref()
    }
    return { stream, release }
  }

  async function admit(site: WebSiteRow, visitor: Visitor): Promise<Refusal | Slot> {
    const slot = reserve(site, visitor)
    if ("status" in slot || site.visibility !== "public") return slot
    try {
      await limiter.consume(`${site.id} ${ipKey(visitor.ip)}`)
      return slot
    } catch (rejection) {
      slot.release()
      const wait = Math.max(1, Math.ceil(((rejection as { msBeforeNext?: number }).msBeforeNext ?? 1000) / 1000))
      return { status: 429, text: SAY.slowDown, headers: { "retry-after": String(wait) } }
    }
  }

  async function connect(site: WebSiteRow): Promise<Refusal | ChannelSocket> {
    const state = webVmOf(ctx, site.workspace_id)
    const process = state?.sites.get(site.id)
    if (state?.status === "starting" || (state?.status === "running" && (!process || process.state === "starting")))
      return { status: 503, text: SAY.starting, headers: RETRY }
    const mux = state?.status === "running" ? state.handle?.mux : null
    if (!mux) return { status: 503, text: SAY.stopped, headers: RETRY }
    if (mux.size >= MAX_STREAMS) return { status: 503, text: SAY.busy, headers: RETRY }
    try {
      return new ChannelSocket(await mux.open({ kind: "tcp", conn: 0, port: site.port }))
    } catch {
      return { status: 503, text: SAY.notListening, headers: RETRY }
    }
  }

  async function open(site: WebSiteRow, visitor: Visitor): Promise<Refusal | (Slot & { socket: ChannelSocket })> {
    const slot = await admit(site, visitor)
    if ("status" in slot) return slot
    const socket = await connect(site)
    if (!("status" in socket)) return { ...slot, socket }
    slot.release()
    return socket
  }

  function idleTimer(onIdle: () => void) {
    let timer: NodeJS.Timeout | undefined
    let ms = web.request_timeout_s * 1000
    return {
      touch(seconds?: number) {
        if (seconds) ms = seconds * 1000
        clearTimeout(timer)
        timer = setTimeout(onIdle, ms)
        timer.unref()
      },
      stop: () => clearTimeout(timer),
    }
  }

  function upstreamHeaders(site: WebSiteRow, req: IncomingMessage, visitor: Visitor, upgrade: boolean): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = {}
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i]!.toLowerCase()
      if (HOP_BY_HOP.has(name) || FORWARDING.has(name) || name === "host" || name === "cookie") continue
      const value = req.rawHeaders[i + 1]!
      const previous = headers[name]
      headers[name] = previous === undefined ? value : Array.isArray(previous) ? [...previous, value] : [String(previous), value]
    }
    const console = new URL(ctx.config.console.base_url)
    const cookies = upstreamCookies(req.headers.cookie)
    if (cookies) headers.cookie = cookies
    if (req.headers["transfer-encoding"]) headers["transfer-encoding"] = "chunked"
    headers.host = siteHost(site)
    headers["x-forwarded-for"] = visitor.ip
    headers["x-forwarded-proto"] = console.protocol.slice(0, -1)
    headers["x-forwarded-host"] = siteHost(site)
    headers["x-forwarded-port"] = console.port || (console.protocol === "https:" ? "443" : "80")
    if (upgrade) {
      headers.connection = "Upgrade"
      headers.upgrade = "websocket"
    } else headers.connection = "close"
    return headers
  }

  async function authRoute(site: WebSiteRow, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const name = url.pathname.slice(AUTH_PREFIX.length)
    if (name === "callback") {
      if (req.method !== "GET") return answer(res, 405, SAY.openInBrowser, { allow: "GET" })
      if (site.visibility !== "private") return answer(res, 404, SAY.noSite)
      const ticket = consumeTicket(ctx, url.searchParams.get("ticket") ?? "")
      const returnTo = url.searchParams.get("return_to") ?? "/"
      if (!ticket || ticket.siteId !== site.id || ticket.returnTo !== returnTo || validReturnTo(returnTo, originOf(ctx, site)) !== returnTo) {
        return answer(res, 403, "This sign-in link is invalid or has expired. Open the app again to sign in.")
      }
      const viewer = siteViewer(ctx, ticket.sessionHash, site)
      if (!viewer || viewer.id !== ticket.userId) return answer(res, 403, "You can't open this app. Ask a Workspace Admin to add you to the workspace.")
      return answer(res, 302, "", { location: returnTo, "set-cookie": siteCookie(ctx, sealSiteCookie(ctx, ticket.sessionHash, site.id)) })
    }
    if (name === "logout") {
      if (req.method !== "POST") return answer(res, 405, SAY.usePost, { allow: "POST" })
      if (crossSite(site, req)) return answer(res, 403, SAY.crossSite)
      const { visitor } = visitorOf(site, req)
      if (visitor.sessionHash) closeWebStreams(ctx, (stream) => stream.siteId === site.id && stream.sessionHash === visitor.sessionHash)
      return answer(res, 200, "Signed out of this app.", { "set-cookie": siteCookie(ctx, null) })
    }
    return answer(res, 404, SAY.noSite)
  }

  function signInRedirect(site: WebSiteRow, req: IncomingMessage): string | null {
    const mode = req.headers["sec-fetch-mode"]
    if ((req.method !== "GET" && req.method !== "HEAD") || (mode !== undefined && mode !== "navigate")) return null
    const returnTo = validReturnTo(req.url, originOf(ctx, site))
    return consoleUrl(`/auth/web?${new URLSearchParams({ site: site.id, return_to: returnTo })}`)
  }

  async function handleRequest(site: WebSiteRow, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", originOf(ctx, site))
    if (url.pathname.startsWith(AUTH_PREFIX)) return authRoute(site, req, res, url)
    const { visitor, signedIn } = visitorOf(site, req)
    if (!signedIn) {
      const location = signInRedirect(site, req)
      const clear = visitor.staleCookie ? { "set-cookie": siteCookie(ctx, null) } : {}
      return location ? answer(res, 302, "", { location, ...clear }) : answer(res, 401, SAY.signIn, clear)
    }
    if (site.visibility === "private" && req.method !== "GET" && req.method !== "HEAD" && crossSite(site, req)) return answer(res, 403, SAY.crossSite)
    const limit = web.max_request_body_mb * MB
    if (Number(req.headers["content-length"] ?? 0) > limit) return answer(res, 413, SAY.tooLarge(web.max_request_body_mb))
    const opened = await open(site, visitor)
    if ("status" in opened) return answer(res, opened.status, opened.text, opened.headers)
    const { stream, release, socket } = opened
    if (res.destroyed || !ctx.runtime.webStreams.has(stream)) {
      release()
      socket.destroy()
      return void res.destroy()
    }

    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      idle.stop()
      release()
      socket.destroy()
    }
    const idle = idleTimer(() => (res.headersSent ? stream.close() : (answer(res, 504, SAY.timeout), finish())))
    stream.close = () => {
      finish()
      res.destroy()
    }
    idle.touch()
    res.once("close", finish)

    const upstream = httpRequest({
      method: req.method,
      path: req.url,
      headers: upstreamHeaders(site, req, visitor, false),
      createConnection: () => socket as unknown as Socket,
    })
    upstream.on("error", () => {
      if (finished) return
      if (!res.headersSent) answer(res, 502, SAY.badGateway)
      else res.destroy()
      finish()
    })
    upstream.on("response", (reply) => {
      const streaming = /^text\/event-stream/i.test(String(reply.headers["content-type"] ?? "")) || reply.headers["content-length"] === undefined
      idle.touch(streaming ? web.stream_idle_timeout_s : web.request_timeout_s)
      res.writeHead(reply.statusCode ?? 502, reply.statusMessage, responseHeaders(reply).flat() as unknown as OutgoingHttpHeaders)
      res.flushHeaders()
      reply.on("data", (chunk: Buffer) => {
        idle.touch()
        if (!res.write(chunk)) reply.pause()
      })
      res.on("drain", () => reply.resume())
      reply.on("end", () => res.end())
      reply.on("error", () => res.destroy())
    })
    let received = 0
    req.on("data", (chunk: Buffer) => {
      received += chunk.length
      idle.touch()
      if (received > limit) {
        req.unpipe(upstream)
        answer(res, 413, SAY.tooLarge(web.max_request_body_mb))
        return finish()
      }
    })
    req.pipe(upstream)
  }

  function validUpgrade(req: IncomingMessage): boolean {
    const key = req.headers["sec-websocket-key"]
    return (
      req.method === "GET" &&
      String(req.headers.upgrade ?? "").toLowerCase() === "websocket" &&
      req.headers["sec-websocket-version"] === "13" &&
      typeof key === "string" &&
      /^[A-Za-z0-9+/]{22}==$/.test(key)
    )
  }

  async function handleUpgrade(site: WebSiteRow, req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    if (!validUpgrade(req)) return answerRaw(client, 400, SAY.badUpgrade)
    const { visitor, signedIn } = visitorOf(site, req)
    if (!signedIn) return answerRaw(client, 401, SAY.signIn)
    if (site.visibility === "private" && req.headers.origin !== originOf(ctx, site)) return answerRaw(client, 403, SAY.crossSite)
    const opened = await open(site, visitor)
    if ("status" in opened) return answerRaw(client, opened.status, opened.text, opened.headers)
    const { stream, release, socket } = opened
    if (client.destroyed || !ctx.runtime.webStreams.has(stream)) {
      release()
      socket.destroy()
      return void client.destroy()
    }

    let upstreamSocket: Duplex | null = null
    let answered = false
    const finish = () => {
      idle.stop()
      release()
      socket.destroy()
      upstreamSocket?.destroy()
    }
    const close = () => {
      finish()
      client.destroy()
    }
    const refuse = (status: number, text: string) => {
      finish()
      answerRaw(client, status, text)
    }
    const idle = idleTimer(() => (answered ? close() : refuse(504, SAY.timeout)))
    stream.close = close
    client.once("close", close)
    client.on("error", close)
    idle.touch()

    const upstream = httpRequest({
      method: "GET",
      path: req.url,
      headers: upstreamHeaders(site, req, visitor, true),
      createConnection: () => socket as unknown as Socket,
    })
    upstream.on("error", () => (answered ? close() : refuse(502, SAY.badGateway)))
    upstream.on("response", (reply) => {
      answered = true
      idle.touch()
      const headers = responseHeaders(reply).filter(([name]) => name.toLowerCase() !== "content-length")
      const lines = [...headers, ["Connection", "close"]].map(([name, value]) => `${name}: ${value}`)
      client.write(`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage ?? ""}\r\n${lines.join("\r\n")}\r\n\r\n`)
      reply.on("data", () => idle.touch())
      reply.pipe(client)
    })
    upstream.on("upgrade", (reply, upgraded, upgradedHead) => {
      answered = true
      upstreamSocket = upgraded
      if (String(reply.headers.upgrade ?? "").toLowerCase() !== "websocket") return refuse(502, SAY.badGateway)
      idle.touch(web.stream_idle_timeout_s)
      const headers = responseHeaders(reply, (name) => !HOP_BY_HOP.has(name) || name === "upgrade" || name === "connection")
      client.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n\r\n`)
      if (upgradedHead.length) client.write(upgradedHead)
      upgraded.on("data", () => idle.touch())
      client.on("data", () => idle.touch())
      upgraded.pipe(client)
      client.pipe(upgraded)
      upgraded.once("close", close)
      upgraded.on("error", close)
    })
    if (head.length) upstream.write(head)
    upstream.end()
  }

  return {
    request(req: IncomingMessage, res: ServerResponse, subdomain: string): void {
      const site = enabledSiteAt(subdomain)
      if (!site) return answer(res, 404, SAY.noSite)
      handleRequest(site, req, res).catch((error) => {
        console.error("hortusd: web app request failed", error)
        answer(res, 502, SAY.badGateway)
      })
    },
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, subdomain: string): void {
      socket.on("error", () => {})
      const site = enabledSiteAt(subdomain)
      if (!site) return answerRaw(socket, 404, SAY.noSite)
      handleUpgrade(site, req, socket, head).catch((error) => {
        console.error("hortusd: web app connection failed", error)
        answerRaw(socket, 502, SAY.badGateway)
      })
    },
  }
}

export function recheckWebStreams(ctx: Ctx): void {
  closeWebStreams(ctx, (stream) => {
    const site = ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE id = ?", stream.siteId)
    if (!site || !site.enabled || !ctx.config.web.base_domain || !getWorkspace(ctx, site.workspace_id)) return true
    if (site.port !== stream.port || site.subdomain !== stream.subdomain) return true
    if (stream.visibility === "public") return site.visibility !== "public"
    const viewer = stream.sessionHash ? siteViewer(ctx, stream.sessionHash, { ...site, visibility: "private" }) : null
    return !viewer || viewer.id !== stream.userId
  })
}

export function routeByHost(ctx: Ctx, server: Server): void {
  const proxy = createWebProxy(ctx)
  const consoleRequest = server.listeners("request") as ((req: IncomingMessage, res: ServerResponse) => void)[]
  const consoleUpgrade = server.listeners("upgrade") as ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)[]
  server.removeAllListeners("request")
  server.removeAllListeners("upgrade")
  ;(server as Server & { shouldUpgradeCallback?: (req: IncomingMessage) => boolean }).shouldUpgradeCallback = (req) => {
    const route = routeOf(ctx, req)
    return route.kind === "console" ? consoleUpgrade.length > 0 : route.kind !== "site" || String(req.headers.upgrade ?? "").toLowerCase() === "websocket"
  }
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const route = routeOf(ctx, req)
    if (route.kind === "site") return proxy.request(req, res, route.subdomain)
    if (route.kind === "unknown") return answer(res, 421, SAY.unknownHost)
    if (route.kind === "bad") return answer(res, 400, SAY.badHost)
    for (const listener of consoleRequest) listener.call(server, req, res)
  })
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const route = routeOf(ctx, req)
    if (route.kind === "site") return proxy.upgrade(req, socket, head, route.subdomain)
    if (route.kind === "unknown") return answerRaw(socket, 421, SAY.unknownHost)
    if (route.kind === "bad") return answerRaw(socket, 400, SAY.badHost)
    for (const listener of consoleUpgrade) listener.call(server, req, socket, head)
  })
}
