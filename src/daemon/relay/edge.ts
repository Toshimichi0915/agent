import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

import { isUnder } from "../../shared/domains.ts"
import { AUTH_PREFIX } from "../../shared/web.ts"
import type { Ctx } from "../context.ts"
import type { WebSiteRow } from "../db/rows.ts"
import { answer, answerRaw, fieldsOf, routeVisit, SAY, siteAt, type Edge, type WebProxy } from "../web/proxy.ts"
import type { RelayConnection } from "./connection.ts"
import { domainNamed, isOn } from "./domains.ts"
import type { ResetCode } from "./frames.ts"
import { canonicalHost } from "./grammar.ts"
import { isListed } from "./routes.ts"
import { storedPolicy } from "./store.ts"
import type { RelayStream } from "./tunnel.ts"

const HEAD_MS = 15_000
const MAX_HEAD = 64 * 1024
const SIGN_IN_PATH = new RegExp(`[/\\\\]${AUTH_PREFIX.slice(1, -1)}([/\\\\]|$)`, "i")

type Problem = { status: number; text: string }

const streamOf = (req: IncomingMessage) => req.socket as unknown as RelayStream
const breakRules = (stream: RelayStream) => stream.reset("ERR_PROTOCOL_VIOLATION")

function followsRules(req: IncomingMessage, upgrade: boolean): boolean {
  const fields = (name: string) => fieldsOf(req, name).map((value) => value.toLowerCase())
  const is = (name: string, value: string) => fields(name).length === 1 && fields(name)[0] === value
  if (req.httpVersion !== "1.1" || !req.url!.startsWith("/")) return false
  if (upgrade) return is("connection", "upgrade") && is("upgrade", "websocket") && !fields("transfer-encoding").length && !Number(req.headers["content-length"])
  return is("connection", "close") && (!fields("transfer-encoding").length || is("transfer-encoding", "chunked"))
}

function isSignInPath(target: string): boolean {
  const path = new URL(`http://site${target}`).pathname
  return SIGN_IN_PATH.test(path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))))
}

function problemWith(req: IncomingMessage, name: string): Problem | null {
  const hosts = fieldsOf(req, "host")
  if (hosts.length !== 1) return { status: 400, text: SAY.badHost }
  if (canonicalHost(hosts[0]!) !== name) return { status: 421, text: SAY.unknownHost }
  return isSignInPath(req.url!) ? { status: 404, text: SAY.noSite } : null
}

export function createEdge(ctx: Ctx, proxy: WebProxy): (stream: RelayStream, from: RelayConnection) => void {
  const awaited = new Map<RelayStream, NodeJS.Timeout>()
  const arrivedOn = new WeakMap<RelayStream, RelayConnection>()

  function stopWaiting(stream: RelayStream): void {
    clearTimeout(awaited.get(stream))
    awaited.delete(stream)
  }

  function publicSite(stream: RelayStream): WebSiteRow | ResetCode {
    const { base_domain } = ctx.config.web
    if (!base_domain) return "ERR_ROUTE_REMOVED"
    const { name } = stream.prelude
    if (name === new URL(ctx.config.console.base_url).hostname) return "ERR_SNI_MISMATCH"
    if (name !== base_domain && !isUnder(name, base_domain)) return siteOnDomain(name, arrivedOn.get(stream)!)
    const route = routeVisit(ctx, stream.prelude)
    const site = route.kind === "site" ? siteAt(ctx, route.subdomain) : null
    if (!site) return "ERR_SNI_MISMATCH"
    if (isPublished(site)) return site
    return !site.enabled && site.last_error === "relay_blocked_sni" ? "ERR_SITE_BLOCKED" : "ERR_ROUTE_REMOVED"
  }

  function siteOnDomain(name: string, { capabilities }: RelayConnection): WebSiteRow | ResetCode {
    const domain = domainNamed(ctx, name)
    if (!domain) return "ERR_SNI_MISMATCH"
    if (domain.status === "blocked") return "ERR_SITE_BLOCKED"
    const site = ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE id = ?", domain.site_id)!
    const allowed = capabilities.has("custom_domains") && storedPolicy(ctx).custom_domains_allowed
    return allowed && isOn(domain.status) && isPublished(site) ? site : "ERR_ROUTE_REMOVED"
  }

  const isPublished = (site: WebSiteRow) => site.visibility === "public" && isListed(ctx, site)

  function edgeOf(stream: RelayStream): Edge {
    return {
      address: stream.prelude.address,
      host: stream.prelude.name,
      reset(code) {
        const site = publicSite(stream)
        stream.reset(typeof site === "string" ? site : code)
      },
    }
  }

  function serve(req: IncomingMessage, upgrade: boolean, refuse: (problem: Problem) => void, forward: (site: WebSiteRow, edge: Edge) => Promise<void> | void) {
    const stream = streamOf(req)
    stopWaiting(stream)
    setImmediate(() => {
      if (stream.destroyed) return
      if (!followsRules(req, upgrade)) return breakRules(stream)
      const site = publicSite(stream)
      if (typeof site === "string") return stream.reset(site)
      const problem = problemWith(req, stream.prelude.name)
      if (problem) return refuse(problem)
      const edge = edgeOf(stream)
      Promise.resolve(forward(site, edge)).catch((error) => {
        console.error("hortusd: a request from the relay could not be served", error)
        edge.reset("ERR_EDGE_BAD_GATEWAY")
      })
    })
  }

  const server = createServer({ maxHeaderSize: MAX_HEAD, requireHostHeader: false, insecureHTTPParser: false })
  Object.assign(server, { httpAllowHalfOpen: true, maxHeadersCount: 0 })
  server.on("clientError", (_error, socket) => breakRules(socket as unknown as RelayStream))
  for (const event of ["checkContinue", "checkExpectation", "connect"]) server.on(event, (req: IncomingMessage) => breakRules(streamOf(req)))
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    serve(
      req,
      false,
      ({ status, text }) => answer(res, status, text),
      (site, edge) => proxy.publicRequest(site, req, res, edge),
    )
  })
  server.on("upgrade", (req, socket, head) => {
    if (head.length) return breakRules(streamOf(req))
    serve(
      req,
      true,
      ({ status, text }) => answerRaw(socket, status, text),
      (site, edge) => proxy.publicUpgrade(site, req, socket, edge),
    )
  })

  return (stream, from) => {
    if (!from.capabilities.has("l7_public_edge")) return breakRules(stream)
    arrivedOn.set(stream, from)
    const site = publicSite(stream)
    if (typeof site === "string") return stream.reset(site)
    stream.whenCutOff = "ERR_EDGE_BAD_GATEWAY"
    awaited.set(
      stream,
      setTimeout(() => breakRules(stream), HEAD_MS),
    )
    stream.once("end", () => awaited.has(stream) && breakRules(stream))
    stream.once("finish", () => stream.destroy())
    stream.once("close", () => stopWaiting(stream))
    server.emit("connection", stream)
  }
}
