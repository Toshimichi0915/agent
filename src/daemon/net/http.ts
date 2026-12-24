import { isIP, type Socket } from "node:net"
import type { Duplex } from "node:stream"
import { Agent, buildConnector, fetch, type Response } from "undici"

import { ApiError } from "../errors.ts"
import { resolveHost, type DnsTransport } from "./dns.ts"
import { check, inBlockedDomain, permits, type Policy, type Verdict } from "./firewall.ts"

export type OpenConnection = { ip: string; port: number; policy: () => Policy; reset: () => void }

export class Connections {
  private readonly open = new Set<OpenConnection>()

  track(connection: OpenConnection): () => void {
    this.open.add(connection)
    return () => this.open.delete(connection)
  }

  reevaluate(): void {
    for (const connection of [...this.open]) {
      if (permits(connection.policy(), connection.ip, connection.port)) continue
      this.open.delete(connection)
      connection.reset()
    }
  }

  get size(): number {
    return this.open.size
  }
}

export type InternalNetwork = { address(host: string): string | null; connect(ip: string, port: number): Promise<Duplex> }

export type Egress = {
  policy: () => Policy
  internal?: InternalNetwork
  connections: Connections
  transport?: DnsTransport
  route?: (ip: string, port: number) => { host: string; port: number }
}

type Refusal = Exclude<Verdict, "allowed"> | "no_address" | "hosted"

const REFUSALS: Record<Refusal, string> = {
  hard_blocked: "it points at this server, a link-local address or a cloud metadata service, which are always blocked",
  relay: "it is the relay through which people reach this server, which sandboxes can't connect to on ports 80 and 443",
  denied: "a System Admin has put that address on the egress deny list",
  dns_port: "DNS servers can't be contacted directly",
  not_public: "it is a private or internal address, and a System Admin has not added it to the egress allow list",
  invalid: "that is not a valid IP address",
  no_address: "that name does not resolve to an address",
  hosted: "this hortus server uses that name's domain for its own web apps or services",
}

export class EgressBlocked extends ApiError {
  constructor(target: string, reason: Refusal) {
    super(502, "egress_blocked", `Connection to ${target} is not allowed: ${REFUSALS[reason]}.`, { reason })
  }
}

const connector = buildConnector({ timeout: 10_000 })

export function createDispatcher(egress: Egress): Agent {
  return new Agent({
    connect: (options, callback) => {
      const hostname = options.hostname.replace(/^\[|\]$/g, "")
      const port = Number(options.port || (options.protocol === "https:" ? 443 : 80))
      if (inBlockedDomain(egress.policy(), hostname)) return callback(new EgressBlocked(`${hostname}:${port}`, "hosted"), null)
      resolveHost(egress.policy(), hostname, egress.transport).then(
        ({ ips, stripped }) => {
          const ip = ips.find((candidate) => permits(egress.policy(), candidate, port))
          const refused = ips[0] ?? stripped[0]
          if (!ip) return callback(new EgressBlocked(`${hostname}:${port}`, refused ? (check(egress.policy(), refused, port) as Refusal) : "no_address"), null)
          const target = egress.route?.(ip, port) ?? { host: ip, port }
          const servername = options.servername ?? (isIP(hostname) ? undefined : hostname)
          connector({ ...options, hostname: target.host, port: String(target.port), servername }, (error, socket) => {
            if (error || !socket) return callback(error ?? new Error("connect failed"), null)
            const now = check(egress.policy(), ip, port)
            if (now !== "allowed") {
              socket.destroy()
              return callback(new EgressBlocked(`${hostname}:${port}`, now as Refusal), null)
            }
            const untrack = egress.connections.track({ ip, port, policy: egress.policy, reset: () => (socket as Socket).destroy() })
            socket.once("close", untrack)
            callback(null, socket)
          })
        },
        (error) => callback(error, null),
      )
    },
  })
}

export type SafeFetchOptions = {
  dispatcher: Agent
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
  signal?: AbortSignal
  redirects: { max: number; sameOrigin?: boolean }
  httpsOnly?: boolean
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])

function httpUrl(input: string | URL, base?: URL, httpsOnly = false): URL {
  let url: URL
  try {
    url = new URL(input, base)
  } catch {
    throw new ApiError(400, "invalid_url", "That is not a valid URL.")
  }
  if (httpsOnly) {
    if (url.protocol !== "https:") throw new ApiError(400, "invalid_url", "Only https:// URLs are allowed.")
  } else if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ApiError(400, "invalid_url", "Only http:// and https:// URLs are allowed.")
  }
  return url
}

function unwrapFetchError(error: unknown): never {
  const cause = error instanceof Error ? error.cause : undefined
  if (cause instanceof ApiError) throw cause
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) throw error
  throw new ApiError(502, "fetch_failed", `The request failed${cause instanceof Error && cause.message ? ` (${cause.message})` : ""}.`)
}

export async function safeFetch(input: string | URL, options: SafeFetchOptions): Promise<Response> {
  let url = httpUrl(input, undefined, options.httpsOnly)
  let { method = "GET", body } = options
  const headers = { ...options.headers }
  for (let hop = 0; ; hop++) {
    const response = await fetch(url, { method, headers, body, signal: options.signal, redirect: "manual", dispatcher: options.dispatcher }).catch(
      unwrapFetchError,
    )
    const location = response.headers.get("location")
    if (!REDIRECTS.has(response.status) || !location) return response
    await response.body?.cancel()
    if (hop >= options.redirects.max) {
      throw new ApiError(
        502,
        "too_many_redirects",
        options.redirects.max ? "The server redirected too many times." : "The server answered with a redirect, which is not followed here.",
      )
    }
    const next = httpUrl(location, url, options.httpsOnly)
    if (next.origin !== url.origin) {
      if (options.redirects.sameOrigin) throw new ApiError(502, "cross_origin_redirect", "The server redirected to a different origin.")
      for (const name of Object.keys(headers)) if (/^(authorization|cookie|proxy-authorization)$/i.test(name)) delete headers[name]
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET"
      body = undefined
      for (const name of Object.keys(headers)) if (/^content-/i.test(name)) delete headers[name]
    }
    url = next
  }
}

export async function readCapped(response: Response, maxBytes: number): Promise<{ data: Buffer; truncated: boolean }> {
  const chunks: Buffer[] = []
  let size = 0
  if (response.body) {
    const reader = response.body.getReader()
    while (size <= maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(value))
      size += value.length
    }
    await reader.cancel()
  }
  return { data: Buffer.concat(chunks).subarray(0, maxBytes), truncated: size > maxBytes }
}
