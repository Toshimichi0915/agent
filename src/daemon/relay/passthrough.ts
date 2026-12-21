import type { Server } from "node:http"
import { TLSSocket, type SecureContext } from "node:tls"
import { createAdaptorServer } from "@hono/node-server"

import type { Ctx } from "../context.ts"
import { markVisit, type Visit } from "../core/visits.ts"
import { serveVnc } from "../http/vnc.ts"
import type { SshService } from "../ssh/server.ts"
import { enabledSiteAt, routeByVisit, routeVisit, type WebProxy } from "../web/proxy.ts"
import { certificateFor, certificateOrdered } from "./certificates.ts"
import { readClientHello, type ClientHello } from "./client-hello.ts"
import type { RelayStream } from "./tunnel.ts"

const HANDSHAKE_MS = 15_000
const HEAD_MS = 15_000
const IDLE_MS = 60_000
const CHECK_MS = 1_000

const PROTOCOLS = { http: "http/1.1", acme: "acme-tls/1", ssh: "hortus-ssh/1" }
const ALERTS = { illegal_parameter: 47, unrecognized_name: 112, no_application_protocol: 120 }

type Service = keyof typeof PROTOCOLS
type Verdict = { alert: keyof typeof ALERTS } | { service: Service; secureContext: SecureContext | null }
type Fetch = Parameters<typeof createAdaptorServer>[0]["fetch"]

function createVisitorServer(ctx: Ctx, fetch: Fetch, proxy: WebProxy): Server {
  const server = createAdaptorServer({ fetch, serverOptions: { connectionsCheckingInterval: CHECK_MS } }) as Server
  Object.assign(server, { headersTimeout: HEAD_MS, keepAliveTimeout: IDLE_MS, keepAliveTimeoutBuffer: 0 })
  serveVnc(ctx, server)
  routeByVisit(ctx, server, proxy)
  server.on("upgrade", (_request, socket) => (socket.allowHalfOpen = false))
  server.emit("listening")
  return server
}

export function createPassthrough(ctx: Ctx, fetch: Fetch, proxy: WebProxy, ssh: SshService | null): (stream: RelayStream) => void {
  const http = createVisitorServer(ctx, fetch, proxy)

  function judge(visit: Visit, hello: ClientHello | null): Verdict {
    const { purpose, name } = visit
    if (hello?.name !== name) return { alert: "illegal_parameter" }
    const offersOnly = (service: Service) => hello.protocols?.length === 1 && hello.protocols[0] === PROTOCOLS[service]
    if (purpose === "ACME_TLS") {
      const secureContext = ctx.runtime.acmeChallenges.get(name)
      return secureContext && offersOnly("acme") ? { service: "acme", secureContext } : { alert: "no_application_protocol" }
    }
    if (purpose === "SSH_TLS") {
      if (name !== new URL(ctx.config.console.base_url).hostname) return { alert: "unrecognized_name" }
      if (!ssh || !ctx.config.relay.ssh_enabled || !offersOnly("ssh")) return { alert: "no_application_protocol" }
      return { service: "ssh", secureContext: certificateFor(ctx, name, "TLSv1.3") }
    }
    const route = routeVisit(ctx, visit)
    if (route.kind === "unknown" || (route.kind === "site" && !enabledSiteAt(ctx, route.subdomain))) return { alert: "unrecognized_name" }
    return { service: "http", secureContext: certificateFor(ctx, name) }
  }

  function serve(service: Service, visit: Visit, socket: TLSSocket): void {
    if (service === "acme") return socket.destroySoon()
    if (service === "ssh") {
      socket.allowHalfOpen = false
      return ssh!.accept(socket, visit.address)
    }
    markVisit(socket, visit)
    http.emit("connection", socket)
  }

  async function accept(stream: RelayStream): Promise<void> {
    const deadline = setTimeout(() => stream.reset("ERR_HANDSHAKE_TIMEOUT"), HANDSHAKE_MS)
    stream.once("close", () => clearTimeout(deadline))
    const visit = stream.prelude
    const hello = await readClientHello(stream)
    if (stream.destroyed) return
    let verdict = judge(visit, hello)
    if ("service" in verdict && verdict.service !== "acme") {
      await certificateOrdered(ctx, visit.name)
      if (stream.destroyed) return
      verdict = judge(visit, hello)
    }
    if ("alert" in verdict) {
      clearTimeout(deadline)
      return void stream.end(Buffer.from([0x15, 3, 3, 0, 2, 2, ALERTS[verdict.alert]]), () => stream.destroy())
    }
    const { service, secureContext } = verdict
    if (!secureContext) return stream.reset("ERR_LOCAL_UNAVAILABLE")
    const socket = new TLSSocket(stream, { isServer: true, secureContext, ALPNProtocols: [PROTOCOLS[service]] })
    socket.on("error", () => {})
    socket.on("_tlsError", () => socket.destroy())
    socket.once("secure", () => {
      clearTimeout(deadline)
      serve(service, visit, socket)
    })
  }

  return (stream) =>
    void accept(stream).catch((error) => {
      console.error("hortusd: a visitor from the relay could not be served", error)
      stream.reset("ERR_LOCAL_UNAVAILABLE")
    })
}
