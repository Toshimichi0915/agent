import { createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer, type Server } from "node:https"
import type { AddressInfo } from "node:net"
import { Duplex } from "node:stream"
import type { TLSSocket } from "node:tls"
import { WebSocketServer, type WebSocket } from "ws"
import { z } from "zod"

import type { ClientHello } from "../src/daemon/relay/client-hello.ts"
import { decodeFrame, encodeFrame, type ControlType, type Frame, type Prelude, type Purpose, type ResetCode } from "../src/daemon/relay/frames.ts"
import { base64url, hostName, id, integer, label, siteId, text, version } from "../src/daemon/relay/grammar.ts"
import { createFakeCa, type FakeCa } from "./fake-ca.ts"

const FIRST_CREDIT = 32_768
const MOST_CREDIT = 262_144
const LARGEST_DATA = 65_536
const DAY_S = 86_400
const ACTIVATION_MS = 45_000
const DRAIN_MS = 150_000
const DRAIN_CHECK_MS = 1000
const HOUR_MS = 3_600_000
const RECORD_MS = 300_000
const MAX_RECORDS = 2
const MAX_SETS_AN_HOUR = 5
const VERIFY_APART_MS = 5000
const VERIFIES_A_MINUTE = 12
const VERIFY_BURST = 4
const REPEATED_FOR_MS = 600_000
const SERVED = ["pending_dns", "provisioning_tls", "active"]

const NOT_PUBLIC = ["localhost", "local", "internal", "arpa", "invalid", "test", "example", "example.com", "example.net", "example.org"]

const hello = z.strictObject({
  protocol: z.string(),
  instance_id: label,
  daemon_version: version,
  transport: z.enum(["quic", "ws"]),
  pubkey: base64url(32),
  signature: base64url(64),
  conn_id: id.min(22),
  replacing_conn_id: id.nullish(),
  capabilities: z.array(z.string().regex(/^[a-z0-9_]{1,32}$/)).max(16),
})
export type Hello = z.output<typeof hello>

const site = z.strictObject({
  site_id: siteId,
  subdomain: label,
  visibility: z.enum(["private", "public"]),
  cache_mode: z.enum(["respect_origin", "bypass"]).optional(),
  custom_domain: hostName.optional(),
  www_redirect: z.literal(true).optional(),
})
const syncRoutes = z.strictObject({
  revision: integer.min(1),
  console: z.strictObject({ host: hostName, ssh_enabled: z.boolean() }),
  web_sites: z.array(site).max(256),
})
export type Routes = z.output<typeof syncRoutes>

const heartbeat = z.strictObject({ ts: integer })
const goaway = z.strictObject({
  code: z.enum(["daemon_shutdown", "instance_leaving", "drained", "config_mismatch", "protocol_violation"]),
  message: text.optional(),
})

const record = { req_id: id, target: z.enum(["web_base", "console"]), txt_value: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }
const REQUESTS = {
  ACME_DNS01_SET: { ack: "ACME_DNS01_ACK", needs: "dns01_wildcard", schema: z.strictObject({ ...record, ttl_s: integer.optional() }) },
  ACME_DNS01_CLEAR: { ack: "ACME_DNS01_CLEAR_ACK", needs: "dns01_wildcard", schema: z.strictObject(record) },
  CACHE_PURGE: {
    ack: "CACHE_PURGE_ACK",
    needs: "l7_public_edge",
    schema: z.discriminatedUnion("scope", [
      z.strictObject({ req_id: id, site_id: siteId, scope: z.literal("site") }),
      z.strictObject({
        req_id: id,
        site_id: siteId,
        scope: z.literal("prefix"),
        prefixes: z
          .array(z.string().regex(/^\/[\x21-\x7e]{0,255}$/))
          .min(1)
          .max(32),
      }),
    ]),
  },
  CUSTOM_DOMAIN_VERIFY: {
    ack: "CUSTOM_DOMAIN_VERIFY_ACK",
    needs: "custom_domains",
    schema: z.strictObject({ req_id: id, site_id: siteId, custom_domain: hostName }),
  },
} as const
export type FakeRequest = { [T in keyof typeof REQUESTS]: { type: T; body: z.output<(typeof REQUESTS)[T]["schema"]> } }[keyof typeof REQUESTS]

const server = { instance_pubkey: base64url(32), hortusd_version: version, preferred_slug: label.optional() }
const ENROLL = {
  "/v1/enroll": z.strictObject({ token_id: base64url(32), token_proof: base64url(32), ...server }),
  "/v1/enroll/start": z.strictObject(server),
  "/v1/enroll/poll": z.strictObject({ device_code: z.string().regex(/^[\x21-\x7e]{1,256}$/) }),
}
type EnrollPath = keyof typeof ENROLL
type Asked = { instance_pubkey: string; preferred_slug?: string; token_id: string; token_proof: string; device_code: string }
type Enrolled = { publicKey: string; answer: object; until: number }
type FakeLogin = {
  publicKey: string
  slug?: string
  userCode: string
  state: "pending" | "denied" | Enrolled
  expires: number
  intervalMs: number
  nextPoll: number
}
export type FakeAnswer = { status: number; headers?: Record<string, string>; body?: object | string } | "drop" | "hang"

type Records = { cname?: string; a?: string[]; aaaa?: string[]; txt?: string[] }
type Targets = { cname_target?: string | null; ipv4?: string[]; ipv6?: string[] }
type NameState = {
  status: string
  error?: string
  www_status?: string
  www_error?: string
  message?: string
  checked_at?: string
  observed?: object
  observed_www?: object
  cert_not_after?: string
  cert_sha256?: string
  www_cert_not_after?: string
}
type Visitor = { purpose: Purpose; name: string; address?: string; port?: number }
export type Route = Purpose | "unrecognized_name" | "no_application_protocol"

export type Instance = { id: string; publicKey: string; consoleHost: string; webBaseDomain: string | null }

export class FakeRelay {
  readonly violations: string[] = []
  readonly connections: FakeConnection[] = []
  readonly ca: string
  readonly pin: string
  readonly endpoint: string
  active: FakeConnection | null = null
  applied: Routes | null = null
  deletions = 0
  mostAttempts = 0

  instances: Instance[] = []
  capabilities = ["tls_alpn01", "dns01_wildcard", "l7_public_edge", "custom_domains"]
  heartbeatIntervalS = 15
  maxConcurrentStreams = 512
  policy: Record<string, unknown> = { plan: "oss", max_web_sites: 0, allow_public_sites: true, custom_domains_allowed: true, max_custom_domains: 0 }
  reservedSubdomains: string[] = []
  blockedSubdomains: string[] = []
  blockedDomains: string[] = []
  domains = new Map<string, NameState>()
  siteNames = new Map<string, NameState>()
  dns = new Map<string, Records>()
  issuesCertificates = true
  propagatedHintMs = 0
  sendsHeartbeats = true
  answersHeartbeats = true
  answersGoaway = true
  closesUnused = true

  tokens: string[] = []
  enrollment: Record<string, unknown> = {}
  login = { interval_s: 5, expires_in_s: 900, verification_url: "https://hortus.test/enroll" }
  onEnroll: ((path: string, asked: Record<string, unknown>) => FakeAnswer | null | undefined) | null = null
  readonly enrollRequests: { path: string; at: number; body: Record<string, unknown> }[] = []

  upgrades = 0
  onUpgrade: (() => string | null) | null = null
  onConnect = (connection: FakeConnection): void => connection.challenge()
  onHello = (connection: FakeConnection, message: Hello): void => connection.authenticate(message)
  onRoutes = (connection: FakeConnection, routes: Routes): void => connection.apply(routes)
  onRequest = (connection: FakeConnection, request: FakeRequest): void => connection.answer(request)

  readonly #server: Server
  readonly #records = new Map<string, number>()
  #recordsSet: number[] = []
  #purges = 0
  #verifies = { tokens: VERIFY_BURST, at: 0, lastOf: new Map<string, number>() }
  #appliedRevision = 0
  #activations = 0
  #latest: FakeConnection | null = null
  readonly #byToken = new Map<string, Enrolled>()
  readonly #logins = new Map<string, FakeLogin>()

  constructor(server: Server, ca: string, pin: string) {
    this.#server = server
    this.ca = ca
    this.pin = pin
    this.endpoint = `localhost:${(server.address() as AddressInfo).port}`
    server.on("request", (request, response) => void this.#onRequest(request, response))
    const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, handleProtocols: () => "hrp.v1" })
    server.on("upgrade", (request, socket, head) => {
      socket.on("error", () => {})
      if (request.url !== "/v1/tunnel") this.violation(`the tunnel was requested at ${request.url}`)
      if (request.headers["sec-websocket-protocol"] !== "hrp.v1") this.violation("the daemon didn't ask for exactly hrp.v1")
      if (request.headers["sec-websocket-extensions"]) this.violation("the daemon offered a WebSocket extension")
      if ((socket as TLSSocket).alpnProtocol !== "http/1.1") this.violation("the daemon didn't offer the ALPN protocol http/1.1")
      if ((socket as TLSSocket & { servername: string }).servername !== "localhost") this.violation("the SNI isn't the relay's host name")
      this.upgrades++
      const refusal = this.onUpgrade?.()
      if (refusal === null) return
      if (refusal) return void socket.end(refusal)
      sockets.handleUpgrade(request, socket, head, (webSocket) => {
        const connection = new FakeConnection(this, webSocket, socket as TLSSocket)
        this.connections.push(connection)
        this.mostAttempts = Math.max(this.mostAttempts, this.connections.filter((other) => other.step === "hello").length)
        this.onConnect(connection)
      })
    })
  }

  async #onRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url!
    if (path === "/healthz") return void response.end()
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const sent = Buffer.concat(chunks).toString()
    const { alpnProtocol, servername } = request.socket as TLSSocket & { servername: string }
    if (request.method !== "POST" || !(path in ENROLL)) this.violation(`${request.method} ${path} was requested`)
    if (request.headers["content-type"] !== "application/json") this.violation(`${path} got the content type ${request.headers["content-type"]}`)
    if (request.headers.host !== this.endpoint) this.violation(`${path} was requested from ${request.headers.host}`)
    if (alpnProtocol !== "http/1.1" || servername !== "localhost") this.violation(`${path} was requested with ALPN ${alpnProtocol} and SNI ${servername}`)
    if (this.tokens.some((token) => sent.includes(token) || JSON.stringify(request.rawHeaders).includes(token))) this.violation("the enrollment token was sent")
    const body = JSON.parse(sent) as Record<string, unknown>
    if (JSON.stringify(body) !== sent) this.violation(`${path} got JSON that isn't compact`)
    const { error } = ENROLL[path as EnrollPath].safeParse(body)
    if (error) this.violation(`${path} got ${sent}: ${z.prettifyError(error)}`)
    this.enrollRequests.push({ path, at: Date.now(), body })
    const answer = this.onEnroll?.(path, body) ?? this.#enroll(path as EnrollPath, body as Asked)
    if (answer === "hang") return
    if (answer === "drop") return void request.socket.destroy()
    const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {})
    response.writeHead(answer.status, { "content-type": "application/json", ...answer.headers }).end(text)
  }

  #enroll(path: EnrollPath, asked: Asked): FakeAnswer {
    const refused = (status: number, error: string, message?: string) => ({ status, body: { error, message } })
    if (path === "/v1/enroll/poll") return { status: 200, body: this.#poll(asked.device_code) }
    const publicKey = asked.instance_pubkey
    const isEnrolled = this.instances.some((instance) => instance.publicKey === publicKey)
    if (path === "/v1/enroll/start") {
      if (isEnrolled) return refused(409, "already_enrolled")
      const { interval_s, expires_in_s } = this.login
      const device_code = randomBytes(24).toString("base64url")
      const user_code = [...randomBytes(8)].map((byte) => "BCDFGHJKLMNPQRSTVWXZ"[byte % 20]).join("")
      const intervalMs = interval_s * 1000
      const times = { expires: Date.now() + expires_in_s * 1000, intervalMs, nextPoll: Date.now() + intervalMs }
      this.#logins.set(device_code, { publicKey, slug: asked.preferred_slug, userCode: user_code, state: "pending", ...times })
      return { status: 200, body: { device_code, user_code, ...this.login } }
    }
    const hash = (token: string) => createHash("sha256").update(token).digest("base64url")
    const token = this.tokens.find((known) => hash(known) === asked.token_id)
    const proves = !!token && createHmac("sha256", token).update(`hrp/1-enroll\n${publicKey}`).digest("base64url") === asked.token_proof
    const before = this.#byToken.get(asked.token_id)
    const isRepeated = before?.publicKey === publicKey && before.until > Date.now()
    if (!proves || (before && !isRepeated)) return refused(401, "invalid_token", "This token was used or never existed.")
    if (isEnrolled && !isRepeated) return refused(409, "already_enrolled")
    const { answer } = isRepeated ? before : this.#newInstance(publicKey, asked.preferred_slug)
    if (!isRepeated) this.#byToken.set(asked.token_id, { publicKey, answer, until: Date.now() + REPEATED_FOR_MS })
    const text = JSON.stringify(answer)
    const mac = createHmac("sha256", token).update(`hrp/1-enroll-response\n${publicKey}\n`).update(text).digest("base64url")
    return { status: 200, headers: { "Hortus-Enroll-MAC": mac }, body: text }
  }

  #newInstance(publicKey: string, wish = "demo"): Enrolled {
    const taken = this.instances.filter(({ id }) => id === wish || id.startsWith(`${wish}-`)).length
    const slug = taken ? `${wish}-${taken + 1}` : wish
    const answer = { instance_id: slug, console_host: `${slug}.hortus.me`, web_base_domain: `${slug}.hortus.app`, ...this.policy, ...this.enrollment }
    this.instances.push({ id: answer.instance_id, publicKey, consoleHost: answer.console_host, webBaseDomain: answer.web_base_domain })
    return { publicKey, answer, until: Date.now() + REPEATED_FOR_MS }
  }

  #poll(deviceCode: string): object {
    const login = this.#logins.get(deviceCode)
    if (!login || (login.state === "pending" && login.expires <= Date.now())) return { status: "expired" }
    if (typeof login.state === "string") return { status: login.state }
    return login.state.until > Date.now() ? { status: "approved", ...login.state.answer } : { status: "expired" }
  }

  decide(userCode: string, approve: boolean): void {
    const login = [...this.#logins.values()].find((known) => known.userCode === userCode && known.state === "pending")
    if (!login) throw new Error(`nobody waits for ${userCode}`)
    login.state = approve ? this.#newInstance(login.publicKey, login.slug) : "denied"
  }

  violation(rule: string): void {
    this.violations.push(rule)
  }

  open(visitor: Visitor): FakeStream {
    if (!this.active) throw new Error("the instance has no active connection")
    return this.active.open(visitor)
  }

  routeFor(hello: ClientHello): Route {
    return (this.applied && this.#latest?.routeFor(hello)) ?? "unrecognized_name"
  }

  redirectFor(name: string): string | null {
    const domain = this.applied?.web_sites.find(({ custom_domain }) => name === `www.${custom_domain}`)?.custom_domain
    return domain && this.domains.get(domain)?.www_status === "active" ? domain : null
  }

  changePolicy(members: Record<string, unknown>): void {
    Object.assign(this.policy, members)
    for (const connection of this.connections) if (connection.step === "open" && !connection.isDraining) connection.control("PLAN_UPDATE", this.policy)
  }

  authenticated(connection: FakeConnection, replacing: string | null): void {
    for (const other of this.othersOf(connection)) {
      other.missedPolicy = true
      if (replacing === null) other.end("GOAWAY", { code: "superseded", by_conn_id: connection.hello!.conn_id })
    }
    if (replacing === null) this.#appliedRevision = 0
  }

  activate(connection: FakeConnection, revision: number): boolean {
    if (connection.step !== "open" || revision <= this.#appliedRevision) return false
    this.#appliedRevision = revision
    if (this.active !== connection) this.active?.startDraining()
    this.#makeActive(connection)
    return true
  }

  #makeActive(connection: FakeConnection): void {
    this.active = this.#latest = connection
    connection.lastActive = ++this.#activations
    connection.stopDraining()
  }

  closed(connection: FakeConnection): void {
    if (this.active !== connection) return
    this.active = null
    const capabilities = [...connection.capabilities].sort().join()
    const next = this.othersOf(connection)
      .filter((other) => other.lastActive > 0 && [...other.capabilities].sort().join() === capabilities)
      .sort((a, b) => b.lastActive - a.lastActive)[0]
    if (!next) return
    next.routes = connection.routes
    next.accepted = connection.accepted
    this.#makeActive(next)
  }

  deleteInstance(connection: FakeConnection): void {
    this.deletions++
    this.active = null
    this.applied = null
    this.domains.clear()
    this.#records.clear()
    for (const other of this.othersOf(connection)) other.end("GOAWAY", { code: "drained" })
  }

  othersOf(connection: FakeConnection): FakeConnection[] {
    return this.connections.filter((other) => other !== connection && other.step === "open" && other.instance === connection.instance)
  }

  txt(fqdn: string): string[] {
    return [...this.#records].filter(([record, until]) => record.startsWith(`${fqdn} `) && until > Date.now()).map(([record]) => record.split(" ")[1]!)
  }

  publish(fqdn: string, value: string): string | null {
    this.#recordsSet = this.#recordsSet.filter((at) => at > Date.now() - HOUR_MS)
    if (this.#recordsSet.length >= MAX_SETS_AN_HOUR) return "dns01_rate_limited"
    if (!this.txt(fqdn).includes(value) && this.txt(fqdn).length >= MAX_RECORDS) return "dns01_limit_exceeded"
    this.#recordsSet.push(Date.now())
    this.#records.set(`${fqdn} ${value}`, Date.now() + RECORD_MS)
    return null
  }

  remove(fqdn: string, value: string): void {
    this.#records.delete(`${fqdn} ${value}`)
  }

  stateOf(kind: "subdomain" | "custom_domain", name: string): NameState {
    const states = kind === "subdomain" ? this.siteNames : this.domains
    const state = states.get(name) ?? (kind === "subdomain" ? { status: "active", ...certificateFor(name), checked_at: inDays(0) } : { status: "pending_dns" })
    states.set(name, state)
    return state
  }

  update(kind: "subdomain" | "custom_domain", name: string, changes: Partial<NameState>): void {
    const state = Object.assign(this.stateOf(kind, name), { checked_at: inDays(0) }, changes)
    if (state.status !== "active") Object.assign(state, { cert_not_after: undefined, cert_sha256: undefined })
    const unchanged = Object.fromEntries(DETAILS.filter((member) => !(member in changes)).map((member) => [member, undefined]))
    for (const connection of this.connections) connection.report(kind, name, { ...state, ...unchanged })
  }

  #addressesOf(name: string) {
    const { cname_target, ipv4 = [], ipv6 = [] } = (this.policy.edge_dns_targets ?? {}) as Targets
    const follow = (at: string): Records => {
      if (at === cname_target) return { a: ipv4, aaaa: ipv6 }
      const records = this.dns.get(at) ?? {}
      return records.cname ? follow(records.cname) : records
    }
    const { a = [], aaaa = [] } = follow(name)
    const unexpected_ips = [...a, ...aaaa].filter((address) => ![...ipv4, ...ipv6].includes(address))
    const error = a.length + aaaa.length === unexpected_ips.length ? "dns_target_mismatch" : unexpected_ips.length ? "dns_mixed_ips" : undefined
    return { error, observed: { cname: this.dns.get(name)?.cname, a, aaaa, unexpected_ips } }
  }

  check({ publicKey }: Instance, name: string): NameState {
    const state = this.stateOf("custom_domain", name)
    if (!SERVED.includes(state.status)) return state
    const key = Buffer.from(publicKey, "base64url")
    const proof = createHash("sha256").update("hortus-domain-verify/1\n").update(key).update(`\n${name}`).digest().subarray(0, 16)
    const txt_matched = !!this.dns.get(`_hortus-verify.${name}`)?.txt?.includes(`hortus-verify=${proof.toString("base64url")}`)
    const { error, observed } = this.#addressesOf(name)
    Object.assign(state, { observed: { ...observed, txt_matched }, checked_at: inDays(0) })
    if (state.status === "active") state.error = txt_matched ? undefined : "txt_expiring"
    else {
      state.error = txt_matched ? error : "dns_txt_missing"
      state.status = state.error ? "pending_dns" : "provisioning_tls"
    }
    if (!state.www_status || state.www_status === "error") return state
    const alias = this.#addressesOf(`www.${name}`)
    state.observed_www = alias.observed
    if (state.status === "pending_dns") return state
    state.www_error = alias.error
    if (alias.error || state.www_status === "pending_dns") state.www_status = alias.error ? "pending_dns" : "provisioning_tls"
    return state
  }

  issue(name: string): void {
    const state = this.stateOf("custom_domain", name)
    if (!this.issuesCertificates) return
    if (state.status === "provisioning_tls") this.update("custom_domain", name, { status: "active", error: undefined, ...certificateFor(name) })
    if (state.www_status === "provisioning_tls") {
      this.update("custom_domain", name, { www_status: "active", www_cert_not_after: certificateFor(`www.${name}`).cert_not_after })
    }
  }

  allowsVerify(siteId: string): boolean {
    const now = performance.now()
    const { tokens, at, lastOf } = this.#verifies
    if (now - (lastOf.get(siteId) ?? -Infinity) < VERIFY_APART_MS - 100) this.violation("two CUSTOM_DOMAIN_VERIFY for a site within 5 seconds")
    lastOf.set(siteId, now)
    const left = Math.min(VERIFY_BURST, tokens + ((now - at) * VERIFIES_A_MINUTE) / 60_000)
    this.#verifies = { tokens: left < 1 ? left : left - 1, at: now, lastOf }
    return left >= 1
  }

  nextPurge(): number {
    return ++this.#purges
  }

  async stop(): Promise<void> {
    for (const connection of this.connections) connection.socket.terminate()
    this.#server.closeAllConnections()
    await new Promise((resolve) => this.#server.close(resolve))
    if (this.violations.length > 0) throw new Error(`The daemon broke the relay protocol:\n${this.violations.join("\n")}`)
  }
}

export async function startFakeRelay(ca?: FakeCa): Promise<FakeRelay> {
  const authority = ca ?? (await createFakeCa())
  const { key, cert, pin } = await authority.issue("localhost")
  const server = createServer({ key, cert, minVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"] })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return new FakeRelay(server, authority.cert, pin)
}

const REPEATED = new Set(["DATA", "EOF"])

export class FakeConnection {
  readonly relay: FakeRelay
  readonly socket: WebSocket
  readonly tls: TLSSocket
  readonly streams = new Map<number, FakeStream>()
  readonly received: { type: ControlType; body: Record<string, unknown> }[] = []
  readonly frames: { type: Frame["type"]; stream: number; size: number }[] = []
  readonly closed: Promise<number>
  readonly nonce = randomBytes(32)
  readonly unanswered = new Set<string>()
  hello: Hello | null = null
  capabilities = new Set<string>()
  routes: Routes | null = null
  accepted: Routes["web_sites"] = []
  goaway: string | null = null
  heartbeatsAcked = 0
  step: "hello" | "open" | "ended" = "hello"
  lastActive = 0
  missedPolicy = false

  readonly #requestIds = new Set<string>()
  readonly #heartbeats = new Map<number, { closed: FakeStream[]; done: () => void }>()
  #serverTime = 0
  #highest = -1
  #lastRevision = 0
  #daemonHeartbeatDue = Infinity
  #daemonHeartbeatUnanswered = false
  #lastTs = 0
  #timer: NodeJS.Timeout | undefined
  #drainTimer: NodeJS.Timeout | undefined
  #drainingSince: number | null = null
  #graceEnds = 0
  #unansweredRoutes: Routes | null = null

  constructor(relay: FakeRelay, socket: WebSocket, tls: TLSSocket) {
    this.relay = relay
    this.socket = socket
    this.tls = tls
    this.closed = new Promise((resolve) => socket.on("close", resolve))
    socket.on("error", () => {})
    socket.on("message", (data, isBinary) => this.#receive(data as Buffer, isBinary))
    socket.on("close", (code) => {
      if (![1000, 1002, 1006, 4000].includes(code)) relay.violation(`the daemon closed the WebSocket with code ${code}`)
      this.#ended()
      relay.closed(this)
      for (const stream of this.streams.values()) stream.lost()
      for (const { done } of this.#heartbeats.values()) done()
    })
  }

  control(type: ControlType, body: object): void {
    if (type === "SYNC_ROUTES_ACK") this.#unansweredRoutes = null
    this.frame({ type: "CONTROL", control: { type, body } })
  }

  frame(frame: Frame): void {
    this.socket.send(encodeFrame(frame))
  }

  end(type: "GOAWAY" | "AUTH_ERROR", body: object): void {
    this.control(type, body)
    this.#ended()
  }

  #ended(): void {
    this.step = "ended"
    clearTimeout(this.#timer)
    clearTimeout(this.#drainTimer)
  }

  get isDraining(): boolean {
    return this.#drainingSince !== null
  }

  drain(grace_s = 60, reason = "rolling_deploy"): void {
    this.#graceEnds = performance.now() + grace_s * 1000
    this.control("DRAIN", { reason, grace_s })
  }

  startDraining(): void {
    this.missedPolicy = true
    this.#drainingSince = performance.now()
    this.#drainTimer = setTimeout(() => this.#checkDrain(), DRAIN_MS)
  }

  stopDraining(): void {
    this.#drainingSince = null
    clearTimeout(this.#drainTimer)
  }

  #checkDrain(): void {
    if (!this.relay.closesUnused) return
    const open = [...this.streams.values()].filter((stream) => stream.isOpen)
    const idle = open.length === 0 && this.unanswered.size === 0
    if (!idle && performance.now() < this.#graceEnds) {
      this.#drainTimer = setTimeout(() => this.#checkDrain(), DRAIN_CHECK_MS)
      return
    }
    for (const stream of open) stream.reset("ERR_DRAIN_EXPIRED")
    this.end("GOAWAY", { code: "drained" })
  }

  challenge(members: object = {}): void {
    this.#serverTime = Math.floor(Date.now() / 1000)
    const body = { protocol: "hrp/1", nonce: this.nonce.toString("base64url"), relay_id: "relay-tyo-01", server_time: this.#serverTime, ...members }
    this.#serverTime = body.server_time
    this.control("AUTH_CHALLENGE", body)
  }

  authenticate(message: Hello, members: object = {}): void {
    const { relay } = this
    const refuse = (code: string) => this.end("AUTH_ERROR", { code })
    if (message.protocol !== "hrp/1" || !message.capabilities.includes("tls_alpn01")) return refuse("protocol_unsupported")
    const instance = relay.instances.find((candidate) => candidate.id === message.instance_id)
    if (!instance) return refuse("unknown_instance")
    if (message.pubkey.toString("base64url") !== instance.publicKey || !this.#verifies(message)) return refuse("invalid_signature")
    const others = relay.connections.filter((other) => other !== this).map((other) => other.hello?.conn_id)
    if ([...others, message.replacing_conn_id].includes(message.conn_id)) return relay.violation("a conn_id was used twice")
    this.capabilities = new Set(message.capabilities.filter((capability) => relay.capabilities.includes(capability)))
    if (!this.capabilities.has("l7_public_edge")) this.capabilities.delete("custom_domains")
    this.control("AUTH_OK", {
      instance_id: instance.id,
      console_host: instance.consoleHost,
      web_base_domain: instance.webBaseDomain,
      capabilities: relay.capabilities,
      max_concurrent_streams: relay.maxConcurrentStreams,
      heartbeat_interval_s: relay.heartbeatIntervalS,
      ...relay.policy,
      ...members,
    })
    this.step = "open"
    this.#drainTimer = setTimeout(() => relay.closesUnused && this.end("GOAWAY", { code: "drained" }), ACTIVATION_MS)
    relay.authenticated(this, message.replacing_conn_id ?? null)
    this.#daemonHeartbeatDue = performance.now() + relay.heartbeatIntervalS * 1000
    this.#scheduleHeartbeat()
  }

  open({ purpose, name, address = "203.0.113.7", port = 51234 }: Visitor): FakeStream {
    if (!this.routes) throw new Error("a relay opens no streams before it has applied routes")
    if ([...this.streams.values()].filter((stream) => stream.isOpen).length >= this.relay.maxConcurrentStreams) throw new Error("no stream is free")
    this.#highest += 2
    const prelude: Prelude = { purpose, name, address, port }
    this.frame({ type: "STREAM_OPEN", stream: this.#highest, prelude })
    const stream = new FakeStream(this, this.#highest, prelude)
    this.streams.set(stream.id, stream)
    return stream
  }

  routeFor({ name, protocols }: ClientHello): Route {
    const { consoleHost, webBaseDomain } = this.instance
    const only = protocols?.length === 1 ? protocols[0] : null
    const ifSpoken = (purpose: Purpose, ...known: string[]): Route =>
      !protocols || known.some((protocol) => protocols.includes(protocol)) ? purpose : "no_application_protocol"
    if (name === consoleHost) {
      if (!this.#consoleAccepted(this.routes!)) return "unrecognized_name"
      if (only === "hortus-ssh/1") return this.routes!.console.ssh_enabled ? "SSH_TLS" : "no_application_protocol"
      return only === "acme-tls/1" ? "ACME_TLS" : ifSpoken("CONSOLE_HTTP", "http/1.1")
    }
    const site = this.accepted.find(({ subdomain }) => name === `${subdomain}.${webBaseDomain}`)
    if (site && (site.visibility === "private" || !this.capabilities.has("l7_public_edge"))) {
      return only === "acme-tls/1" ? "ACME_TLS" : ifSpoken("WEB_HTTP", "http/1.1")
    }
    const servesDomain = this.accepted.some(({ custom_domain }) => custom_domain === name) && this.relay.domains.get(name)?.status === "active"
    return site || servesDomain || this.relay.redirectFor(name) ? ifSpoken("WEB_PUBLIC_HTTP", "h2", "http/1.1") : "unrecognized_name"
  }

  async sync(): Promise<void> {
    const ts = (this.#lastTs = Math.max(this.#lastTs + 1, Date.now()))
    const done = new Promise<void>((resolve) => {
      this.#heartbeats.set(ts, { closed: [...this.streams.values()].filter((stream) => !stream.isOpen), done: resolve })
    })
    this.control("HEARTBEAT", { ts })
    await done
  }

  apply(routes: Routes): void {
    if (!this.relay.activate(this, routes.revision)) return
    for (const { custom_domain } of this.relay.applied?.web_sites ?? []) {
      if (custom_domain && !routes.web_sites.some((entry) => entry.custom_domain === custom_domain)) this.relay.domains.delete(custom_domain)
    }
    this.relay.applied = routes
    this.routes = routes
    const { accepted, rejected, domains } = this.#evaluate(routes)
    this.accepted = accepted
    for (const stream of this.streams.values()) {
      const refusal = stream.isOpen && this.#refusalFor(stream.prelude, accepted)
      if (refusal) stream.reset(refusal)
    }
    const { plan, max_web_sites, allow_public_sites, custom_domains_allowed, max_custom_domains } = this.relay.policy
    const consoleAccepted = this.#consoleAccepted(routes)
    this.control("SYNC_ROUTES_ACK", {
      revision: routes.revision,
      ...{ plan, max_web_sites, allow_public_sites, custom_domains_allowed, max_custom_domains },
      console_accepted: consoleAccepted,
      ssh_accepted: consoleAccepted && routes.console.ssh_enabled,
      accepted: accepted.map(({ site_id }) => site_id),
      rejected,
      ...(this.capabilities.has("custom_domains") && { custom_domains: domains }),
    })
    this.#reportAll(accepted)
    if (this.missedPolicy) this.control("PLAN_UPDATE", this.relay.policy)
    this.missedPolicy = false
  }

  #reportAll(accepted: Routes["web_sites"]): void {
    const { relay, instance } = this
    for (const { subdomain, visibility, custom_domain } of accepted) {
      const host = `${subdomain}.${instance.webBaseDomain}`
      if (visibility === "public") this.report("subdomain", host, relay.stateOf("subdomain", host))
      if (!custom_domain || !this.capabilities.has("custom_domains")) continue
      if (relay.stateOf("custom_domain", custom_domain).checked_at) this.report("custom_domain", custom_domain, relay.stateOf("custom_domain", custom_domain))
      else if (SERVED.includes(relay.stateOf("custom_domain", custom_domain).status)) {
        relay.update("custom_domain", custom_domain, relay.check(instance, custom_domain))
        relay.issue(custom_domain)
      }
    }
  }

  report(kind: "subdomain" | "custom_domain", hostname: string, state: NameState): void {
    const needs = kind === "subdomain" ? "l7_public_edge" : "custom_domains"
    if (this.step !== "open" || this.isDraining || !this.capabilities.has(needs)) return
    const site = this.relay.active?.accepted.find(({ subdomain, visibility, custom_domain }) =>
      kind === "custom_domain" ? custom_domain === hostname : visibility === "public" && hostname === `${subdomain}.${this.instance.webBaseDomain}`,
    )
    if (site) this.control("EDGE_TLS_STATUS", { hostname_kind: kind, site_id: site.site_id, hostname, ...state })
  }

  answer(request: FakeRequest): void {
    const { relay } = this
    switch (request.type) {
      case "ACME_DNS01_SET": {
        const { target, txt_value } = request.body
        if (!this.#domainOf(target)) return this.reply(request, { ok: false, error: "dns01_invalid_request" })
        const fqdn = `_acme-challenge.${this.#domainOf(target)}`
        const error = relay.publish(fqdn, txt_value)
        if (error) return this.reply(request, { ok: false, error })
        return this.reply(request, { ok: true, fqdn, propagated_hint_ms: relay.propagatedHintMs, expires_in_s: 300 })
      }
      case "ACME_DNS01_CLEAR":
        relay.remove(`_acme-challenge.${this.#domainOf(request.body.target)}`, request.body.txt_value)
        return this.reply(request, { ok: true })
      case "CACHE_PURGE":
        return this.reply(request, { ok: true, purged_generation: this.relay.nextPurge() })
      case "CUSTOM_DOMAIN_VERIFY": {
        const { site_id, custom_domain } = request.body
        if (!this.accepted.some((entry) => entry.site_id === site_id && entry.custom_domain === custom_domain)) {
          relay.violation(`a CUSTOM_DOMAIN_VERIFY for ${custom_domain}, which isn't in the routes that the relay accepted`)
          return this.reply(request, { ok: false, rpc_error: "unknown_site" })
        }
        if (!relay.allowsVerify(site_id)) return this.reply(request, { ok: false, rpc_error: "rate_limited" })
        const unchecked = { observed: { a: [], aaaa: [], txt_matched: false, unexpected_ips: [] }, checked_at: inDays(0) }
        this.reply(request, { ok: true, site_id, custom_domain, ...unchecked, ...relay.check(this.instance, custom_domain) })
        return relay.issue(custom_domain)
      }
    }
  }

  reply(request: { type: FakeRequest["type"]; body: { req_id: string } }, members: object): void {
    this.unanswered.delete(request.body.req_id)
    this.control(REQUESTS[request.type].ack, { req_id: request.body.req_id, ...members })
  }

  get instance(): Instance {
    return this.relay.instances.find((instance) => instance.id === this.hello?.instance_id)!
  }

  #domainOf(target: "web_base" | "console"): string | null {
    return target === "console" ? this.instance.consoleHost : this.instance.webBaseDomain
  }

  #verifies({ instance_id, conn_id, pubkey, signature }: Hello): boolean {
    const time = Buffer.alloc(8)
    time.writeBigUInt64BE(BigInt(this.#serverTime))
    const lines = [
      Buffer.from("hrp/1-auth"),
      Buffer.from(instance_id),
      Buffer.from("relay-tyo-01"),
      this.nonce,
      time,
      Buffer.from(conn_id),
      this.tls.exportKeyingMaterial(32, "EXPORTER-Channel-Binding", Buffer.alloc(0)),
    ]
    const signed = Buffer.concat(lines.flatMap((line, i) => (i === 0 ? [line] : [Buffer.from([0x0a]), line])))
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pubkey.toString("base64url") }, format: "jwk" })
    return verify(null, signed, key, signature)
  }

  #receive(data: Buffer, isBinary: boolean): void {
    if (this.step === "ended") return
    try {
      if (!isBinary) throw new Error("a text message")
      const frame = decodeFrame(data)
      this.frames.push({ type: frame.type, stream: frame.type === "CONTROL" ? 0 : frame.stream, size: frame.type === "DATA" ? frame.data.length : 0 })
      if (frame.type === "CONTROL") this.#onControl(frame.control.type, frame.control.body as Record<string, unknown>)
      else this.#onStreamFrame(frame)
    } catch (error) {
      this.relay.violation(error instanceof z.ZodError ? z.prettifyError(error) : (error as Error).message)
      this.end("GOAWAY", { code: "protocol_violation" })
    }
  }

  #onStreamFrame(frame: Exclude<Frame, { type: "CONTROL" }>): void {
    if (this.step !== "open") throw new Error(`${frame.type} before AUTH_OK`)
    if (frame.type === "STREAM_OPEN") throw new Error("the daemon sent STREAM_OPEN")
    const stream = this.streams.get(frame.stream)
    if (!stream) throw new Error(`${frame.type} on stream ${frame.stream}, which the relay never opened`)
    stream.receive(frame)
  }

  #onControl(type: ControlType, body: Record<string, unknown>): void {
    if (this.goaway) throw new Error(`${type} after GOAWAY`)
    this.received.push({ type, body })
    if (type === "GOAWAY") return this.#onGoaway(goaway.parse(body).code)
    if (this.step === "hello") {
      if (type !== "HELLO" || this.hello) throw new Error(`${type} when HELLO or nothing was due`)
      this.hello = hello.parse(body)
      return this.relay.onHello(this, this.hello)
    }
    switch (type) {
      case "HEARTBEAT":
        return this.#onHeartbeat(heartbeat.parse(body).ts)
      case "HEARTBEAT_ACK":
        return this.#onHeartbeatAck(heartbeat.parse(body).ts)
      case "SYNC_ROUTES":
        return this.relay.onRoutes(this, this.#checkRoutes(syncRoutes.parse(body)))
      case "ACME_DNS01_SET":
      case "ACME_DNS01_CLEAR":
      case "CACHE_PURGE":
      case "CUSTOM_DOMAIN_VERIFY": {
        const { needs, schema } = REQUESTS[type]
        if (!this.capabilities.has(needs)) throw new Error(`${type} without ${needs}`)
        const request = { type, body: schema.parse(body) } as FakeRequest
        const { req_id } = request.body
        if (this.#requestIds.has(req_id)) throw new Error(`req_id ${req_id} was used twice`)
        this.#requestIds.add(req_id)
        this.unanswered.add(req_id)
        if (this.unanswered.size > 64) throw new Error("more than 64 unanswered requests")
        return this.relay.onRequest(this, request)
      }
      default:
        throw new Error(`${type}, which the daemon may not send now`)
    }
  }

  #onGoaway(code: string): void {
    this.goaway = code
    if (!this.relay.answersGoaway) return
    if (code === "instance_leaving" && this.step === "open") this.relay.deleteInstance(this)
    this.socket.close(code === "protocol_violation" ? 1002 : code === "instance_leaving" && this.step === "open" ? 4000 : 1000)
  }

  answerHeartbeat(ts: number): void {
    this.#daemonHeartbeatUnanswered = false
    this.#daemonHeartbeatDue = performance.now() + this.relay.heartbeatIntervalS * 1000
    this.control("HEARTBEAT_ACK", { ts })
  }

  #onHeartbeat(ts: number): void {
    if (this.#daemonHeartbeatUnanswered) throw new Error("a second HEARTBEAT before the first was answered")
    if (performance.now() < this.#daemonHeartbeatDue - 100) throw new Error("a HEARTBEAT before it was due")
    this.#daemonHeartbeatUnanswered = true
    if (this.relay.answersHeartbeats) this.answerHeartbeat(ts)
  }

  #onHeartbeatAck(ts: number): void {
    const sent = this.#heartbeats.get(ts)
    if (!sent) throw new Error("a HEARTBEAT_ACK for no HEARTBEAT")
    this.#heartbeats.delete(ts)
    for (const stream of sent.closed) stream.closeSeen = true
    this.heartbeatsAcked++
    sent.done()
  }

  #scheduleHeartbeat(): void {
    if (!this.relay.sendsHeartbeats) return
    this.#timer = setTimeout(() => {
      void this.sync().then(() => this.step === "open" && this.#scheduleHeartbeat())
    }, this.relay.heartbeatIntervalS * 1000)
  }

  #checkRoutes(routes: Routes): Routes {
    if (routes.revision <= this.#lastRevision) throw new Error("a SYNC_ROUTES revision that didn't grow")
    this.#lastRevision = routes.revision
    if (this.#unansweredRoutes && !this.missedPolicy && !removesExposure(this.#unansweredRoutes, routes)) {
      throw new Error("a SYNC_ROUTES that could have waited for the reply to the one before")
    }
    this.#unansweredRoutes = routes
    if (new Set(routes.web_sites.map(({ site_id }) => site_id)).size < routes.web_sites.length) throw new Error("a site_id listed twice")
    if (routes.web_sites.filter(({ custom_domain }) => custom_domain).length > 48) throw new Error("more than 48 custom domains")
    for (const { visibility, cache_mode, custom_domain, www_redirect } of routes.web_sites) {
      const isPublic = visibility === "public"
      if (cache_mode && !(isPublic && this.capabilities.has("l7_public_edge"))) throw new Error("a cache_mode that doesn't apply")
      if (custom_domain && !(isPublic && this.capabilities.has("custom_domains"))) throw new Error("a custom_domain that doesn't apply")
      if (www_redirect && !custom_domain) throw new Error("a www_redirect without a custom_domain")
    }
    if (!this.instance.webBaseDomain && routes.web_sites.length > 0) throw new Error("sites without a web base domain")
    return routes
  }

  #consoleAccepted(routes: Routes): boolean {
    return routes.console.host === this.instance.consoleHost
  }

  #evaluate({ web_sites }: Routes) {
    const { relay, instance } = this
    const limit = Number(relay.policy.max_web_sites) || 256
    const accepted: Routes["web_sites"] = []
    const rejected: { site_id: string; subdomain: string; reason: string }[] = []
    const seen = new Set<string>()
    for (const entry of web_sites) {
      const { site_id, subdomain, visibility } = entry
      const rules = {
        invalid_host: relay.reservedSubdomains.includes(subdomain) || `${subdomain}.${instance.webBaseDomain}`.length > 253,
        duplicate_host: seen.has(subdomain),
        web_hosting_disabled: !instance.webBaseDomain,
        blocked_sni: relay.blockedSubdomains.includes(subdomain) || this.#blocked(`${subdomain}.${instance.webBaseDomain}`),
        public_requires_verification: visibility === "public" && !relay.policy.allow_public_sites,
        quota_exceeded: accepted.length >= limit,
      }
      const broken = Object.entries(rules).find(([, applies]) => applies)
      seen.add(subdomain)
      if (broken) rejected.push({ site_id, subdomain, reason: broken[0] })
      else accepted.push(entry)
    }
    return { accepted, rejected, domains: this.#evaluateDomains(accepted) }
  }

  #evaluateDomains(accepted: Routes["web_sites"]): object[] {
    if (!this.capabilities.has("custom_domains")) return []
    const { policy, domains } = this.relay
    const limit = Math.min(Number(policy.max_custom_domains) || 48, 48)
    const names = new Set<string>()
    let counted = 0
    const decide = (domain: string, entryNames: string[]): NameState => {
      if (this.#blocked(domain)) return { status: "blocked", error: "blocked_domain" }
      if (!this.#allowed(domain, 238)) return { status: "error", error: "invalid_domain" }
      const taken = entryNames.some((name) => names.has(name))
      for (const name of entryNames) names.add(name)
      if (taken) return { status: "error", error: "duplicate_domain" }
      const known = domains.get(domain)
      if (known?.error === "domain_reclaimed") return known
      if (!policy.custom_domains_allowed) return { status: "paused_quota", error: "custom_domains_disabled" }
      if (counted >= limit) return { status: "paused_quota", error: "quota_exceeded" }
      counted++
      return known && SERVED.includes(known.status) ? known : { status: "pending_dns" }
    }
    return accepted.flatMap(({ site_id, custom_domain, www_redirect }) => {
      if (!custom_domain) return []
      const alias = `www.${custom_domain}`
      const decided = decide(custom_domain, www_redirect ? [custom_domain, alias] : [custom_domain])
      const hasAlias = www_redirect && SERVED.includes(decided.status)
      const wwwError = this.#blocked(alias)
        ? "blocked_domain"
        : custom_domain.startsWith("www.") || alias === this.instance.webBaseDomain || !this.#allowed(alias, 253)
          ? "invalid_domain"
          : undefined
      const noAlias = { www_status: undefined, www_error: undefined, observed_www: undefined, www_cert_not_after: undefined }
      const state = {
        ...domains.get(custom_domain),
        error: undefined,
        ...decided,
        ...(!hasAlias && noAlias),
        ...(hasAlias && (wwwError ? { ...noAlias, www_status: "error", www_error: wwwError } : { www_status: decided.www_status ?? "pending_dns" })),
        ...(decided.status !== "active" && { cert_not_after: undefined, cert_sha256: undefined }),
      }
      if (hasAlias && !wwwError && !decided.www_status) state.checked_at = undefined
      domains.set(custom_domain, state)
      const { status, error, www_status, www_error } = state
      return [{ site_id, custom_domain, status, reason: error, www_status, www_error }]
    })
  }

  #blocked(domain: string): boolean {
    return this.relay.blockedDomains.some((name) => isOrIsUnder(domain, name))
  }

  #allowed(domain: string, longest: number): boolean {
    const { id, consoleHost, webBaseDomain } = this.instance
    const foreign = this.relay.instances.filter((other) => other.id !== id).flatMap((other) => [other.consoleHost, other.webBaseDomain ?? other.consoleHost])
    const labels = domain.split(".")
    return (
      domain.length >= 4 &&
      domain.length <= longest &&
      labels.length >= 2 &&
      labels.at(-1)!.length >= 2 &&
      ![...NOT_PUBLIC, consoleHost].some((name) => isOrIsUnder(domain, name)) &&
      !domain.endsWith(`.${webBaseDomain}`) &&
      !foreign.some((name) => isOrIsUnder(domain, name) || isOrIsUnder(name, domain))
    )
  }

  #refusalFor({ purpose, name }: Prelude, accepted: Routes["web_sites"]): ResetCode | null {
    const { consoleHost, webBaseDomain } = this.instance
    if (name === consoleHost) {
      if (!this.#consoleAccepted(this.routes!)) return "ERR_ROUTE_REMOVED"
      return purpose === "SSH_TLS" && !this.routes!.console.ssh_enabled ? "ERR_ROUTE_REMOVED" : null
    }
    if (this.#blocked(name) || this.relay.blockedSubdomains.some((subdomain) => name === `${subdomain}.${webBaseDomain}`)) return "ERR_SITE_BLOCKED"
    const byName = accepted.find(({ subdomain, custom_domain }) => name === `${subdomain}.${webBaseDomain}` || name === custom_domain)
    const edge = byName?.visibility === "public" && this.capabilities.has("l7_public_edge")
    return byName && edge === (purpose === "WEB_PUBLIC_HTTP") ? null : "ERR_ROUTE_REMOVED"
  }
}

const removesExposure = (before: Routes, after: Routes) =>
  (before.console.ssh_enabled && !after.console.ssh_enabled) ||
  before.web_sites.some((site) => {
    const now = after.web_sites.find(({ site_id }) => site_id === site.site_id)
    return (
      !now ||
      now.subdomain !== site.subdomain ||
      (site.visibility === "public" && now.visibility === "private") ||
      (site.custom_domain && now.custom_domain !== site.custom_domain) ||
      (site.www_redirect && !now.www_redirect)
    )
  })
const isOrIsUnder = (name: string, parent: string) => name === parent || name.endsWith(`.${parent}`)
const DETAILS = ["observed", "observed_www", "cert_not_after", "cert_sha256", "www_cert_not_after"]
const certificateFor = (name: string) => ({ cert_not_after: inDays(90), cert_sha256: createHash("sha256").update(name).digest("hex") })
const inDays = (days: number) => new Date(Date.now() + days * DAY_S * 1000).toISOString()

export class FakeStream extends Duplex {
  readonly id: number
  readonly prelude: Prelude
  grants = true
  closeSeen = false
  resetWith: ResetCode | null = null
  ended = false
  sendCredit = FIRST_CREDIT

  readonly #connection: FakeConnection
  #allowed = FIRST_CREDIT
  #eofSent = false
  #resetSent = false
  #lost = false
  #pending: Buffer = Buffer.alloc(0)
  #written: (() => void) | null = null

  constructor(connection: FakeConnection, streamId: number, prelude: Prelude) {
    super()
    this.#connection = connection
    this.id = streamId
    this.prelude = prelude
    this.on("error", () => {})
  }

  get isOpen(): boolean {
    return !this.#lost && !this.#resetSent && this.resetWith === null && !(this.#eofSent && this.ended)
  }

  grant(delta: number): void {
    this.#allowed += delta
    this.#connection.frame({ type: "WINDOW_ADJUST", stream: this.id, delta })
  }

  receive(frame: Exclude<Frame, { type: "CONTROL" | "STREAM_OPEN" }>): void {
    if (this.resetWith) throw new Error(`${frame.type} on stream ${this.id} after the daemon reset it`)
    if (this.ended && REPEATED.has(frame.type)) throw new Error(`${frame.type} on stream ${this.id} after the daemon's EOF`)
    if (!this.isOpen && this.closeSeen) throw new Error(`${frame.type} on stream ${this.id}, which the daemon knew was closed`)
    if (frame.type === "DATA") {
      this.#allowed -= frame.data.length
      if (this.#allowed < 0) throw new Error(`more DATA on stream ${this.id} than it had credit for`)
    }
    if (!this.isOpen) return
    switch (frame.type) {
      case "DATA":
        this.push(frame.data)
        if (this.grants && this.#allowed <= MOST_CREDIT / 2) this.grant(MOST_CREDIT - this.#allowed)
        return
      case "EOF":
        this.ended = true
        return void this.push(null)
      case "WINDOW_ADJUST":
        this.sendCredit += frame.delta
        if (this.sendCredit > MOST_CREDIT) throw new Error(`more than ${MOST_CREDIT} bytes of credit on stream ${this.id}`)
        return this.#flush()
      case "RESET":
        this.resetWith = frame.code
        this.destroy(new Error(`the daemon reset the stream with ${frame.code}`))
    }
  }

  reset(code: ResetCode = "ERR_NO_ERROR"): void {
    if (this.isOpen) {
      this.#resetSent = true
      this.#connection.frame({ type: "RESET", stream: this.id, code })
    }
    if (!this.destroyed) this.destroy()
  }

  lost(): void {
    if (!this.isOpen) return
    this.#lost = true
    this.destroy(new Error("the connection closed"))
  }

  override _read(): void {}

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.#pending = chunk
    this.#written = callback
    this.#flush()
  }

  override _final(callback: () => void): void {
    if (this.isOpen) {
      this.#connection.frame({ type: "EOF", stream: this.id })
      this.#eofSent = true
    }
    callback()
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    this.reset()
    callback(error)
  }

  #flush(): void {
    while (this.isOpen && this.#pending.length > 0 && this.sendCredit > 0) {
      const data = this.#pending.subarray(0, Math.min(this.sendCredit, LARGEST_DATA))
      this.#pending = this.#pending.subarray(data.length)
      this.sendCredit -= data.length
      this.#connection.frame({ type: "DATA", stream: this.id, data })
    }
    if (this.#pending.length > 0) return
    const written = this.#written
    this.#written = null
    written?.()
  }
}
