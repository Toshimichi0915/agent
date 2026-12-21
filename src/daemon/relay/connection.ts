import { readFileSync } from "node:fs"
import type { TLSSocket } from "node:tls"
import { WebSocket, type ClientOptions } from "ws"

import { splitHostPort } from "../config.ts"
import type { Ctx } from "../context.ts"
import { DialError, dialRelay, readCaBundle } from "./dial.ts"
import { decodeFrame, encodeFrame, ProtocolViolation, type ControlFrame, type ControlType } from "./frames.ts"
import { cleanText, says, secondsUntil } from "./grammar.ts"
import { signHello } from "./identity.ts"
import {
  authChallenge,
  authError,
  authOk,
  drain,
  edgeTlsStatus,
  goaway,
  heartbeat,
  mistakesIn,
  parseBody,
  parsePolicy,
  PROTOCOL,
  replies,
  replyId,
  syncRoutesAck,
  type AuthOk,
  type Capability,
  type Challenge,
  type EdgeTlsStatus,
  type Goaway,
  type GoawayCode,
  type Policy,
  type RelayLimits,
  type Reply,
  type Requests,
  type RequestType,
  type Sent,
  type SyncRoutes,
  type SyncRoutesAck,
} from "./messages.ts"
import { activeEnrollment, identityKey, markJoined, newConnId, savePolicy, type ActiveEnrollment } from "./store.ts"
import { Tunnel, type RelayStream } from "./tunnel.ts"

const SETUP_MS = 20_000
const STEP_MS = 10_000
const GOAWAY_MS = 2_000
const LEAVING_MS = 25_000
const CLOSE_MS = 2_000
const MAX_WS_MESSAGE = 128 * 1024
const MAX_CLOCK_DIFFERENCE_S = 300
const CLOCK_WARNING_S = 60
const PROVEN_MS = 60_000
const MAX_HEARTBEATS = 10
const SILENT_HEARTBEATS = 3
const MAX_UNANSWERED = 64
const MAX_UNREAD = 1024 * 1024
const ROUTES_REPLY_MS = 30_000
const MAX_ROUTES_REPLY_MS = 5 * 60_000
const REPORTS_APART_MS = 1_000
const MAX_HELD_STATUSES = 4_000
const NORMAL_CLOSE = 1000
const VIOLATION_CLOSE = 1002
const LEFT_CLOSE = 4000

export const { version } = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }

const REPLY_MS: Record<RequestType, number> = { ACME_DNS01_SET: 30_000, ACME_DNS01_CLEAR: 30_000, CACHE_PURGE: 30_000, CUSTOM_DOMAIN_VERIFY: 20_000 }

const ASKS: Record<RequestType, string> = {
  ACME_DNS01_SET: "add a DNS record",
  ACME_DNS01_CLEAR: "remove a DNS record",
  CACHE_PURGE: "clear its cached copies",
  CUSTOM_DOMAIN_VERIFY: "check a custom domain",
}

const NEEDS: Partial<Record<ControlType, Capability>> = {
  ACME_DNS01_SET: "dns01_wildcard",
  ACME_DNS01_ACK: "dns01_wildcard",
  ACME_DNS01_CLEAR: "dns01_wildcard",
  ACME_DNS01_CLEAR_ACK: "dns01_wildcard",
  CACHE_PURGE: "l7_public_edge",
  CACHE_PURGE_ACK: "l7_public_edge",
  CUSTOM_DOMAIN_VERIFY: "custom_domains",
  CUSTOM_DOMAIN_VERIFY_ACK: "custom_domains",
}

const UPDATE_BOTH = "Update hortus, and ask the Relay's operator to update the Relay."

const AUTH_ERRORS = {
  invalid_signature:
    "The Relay doesn't accept that this server is the one that was enrolled. Either the Relay has another key for it, or something between this server and the Relay intercepts the connection.",
  unknown_instance:
    "The Relay doesn't know this server. If you added it to the Relay's configuration yourself, its key is missing there, or its instance ID isn't the one you gave with --instance-id. Once both match, run hortus relay on to try again at once. Otherwise, enroll this server with the Relay again.",
  instance_suspended: "The Relay suspended this server. Ask the Relay's operator why.",
  protocol_unsupported: `hortus and the Relay are too many versions apart to work together. ${UPDATE_BOTH}`,
  rate_limited: "The Relay is limiting how often this server may connect.",
}

type AuthErrorCode = keyof typeof AUTH_ERRORS

const GOAWAYS: Partial<Record<Goaway["code"], string>> = {
  instance_suspended: AUTH_ERRORS.instance_suspended,
  instance_revoked: "The Relay ended this server's enrollment. Enroll it with the Relay again.",
  protocol_violation: `The Relay didn't understand hortus. ${UPDATE_BOTH}`,
  internal_error: "The Relay closed the connection because of a problem of its own.",
}

type PlainKind =
  "refused" | "certificate" | "wrong_protocol" | "clock" | "config_mismatch" | "missing_capability" | "violation" | "unanswered" | "silent" | "lost" | "left"

export type CloseCause = { message: string; detail?: string } & (
  | { kind: PlainKind }
  | { kind: "http_status"; status: number; retryAfterS: number | null }
  | { kind: "auth_error"; code: AuthErrorCode; retryAfterS: number | null }
  | { kind: "goaway"; code: Goaway["code"]; byConnId: string | null }
  | { kind: "closed"; code: GoawayCode }
)

export class ConnectError extends Error {
  override readonly cause: CloseCause

  constructor(cause: CloseCause) {
    super(cause.message)
    this.cause = cause
  }
}

export class RequestError extends Error {
  readonly kind: "refused" | "malformed" | "timeout" | "closed"
  readonly code: string | null

  constructor(kind: RequestError["kind"], message: string, code: string | null = null) {
    super(message)
    this.kind = kind
    this.code = code
  }
}

export type Reports = { policy: Policy | null; statuses: EdgeTlsStatus[] }
export type RelayMessage =
  { type: "SYNC_ROUTES_ACK"; body: SyncRoutesAck } | { type: "REPORTS"; body: Reports } | { type: "DRAIN"; body: { reason: string; grace_s: number } }

export type ConnectionOptions = {
  capabilities: Capability[]
  replacing: string | null
  signal: AbortSignal
  onStream(stream: RelayStream, connection: RelayConnection): void
  onMessage(message: RelayMessage, connection: RelayConnection): void
  onProven(connection: RelayConnection): void
  onFirstRtt(): void
}

type Transport = { tls: TLSSocket; socket: WebSocket }
type Request = {
  type: RequestType
  body: Requests[RequestType]
  resolve(reply: Reply<RequestType>): void
  reject(error: RequestError): void
  timer?: NodeJS.Timeout
}

export async function openConnection(ctx: Ctx, options: ConnectionOptions): Promise<RelayConnection> {
  const { signal } = options
  const trusted = trustSettings(ctx.config.relay)
  const connection = new RelayConnection(ctx, await connectSocket(ctx, signal), options, trusted)
  const stopListening = onAbort(signal, () => connection.abort())
  const cause = await Promise.race([connection.authenticated, connection.closed])
  stopListening()
  if (signal.aborted) {
    await connection.closed
    throw signal.reason
  }
  if (cause) throw new ConnectError(cause)
  return connection
}

function onAbort(signal: AbortSignal, abort: () => void): () => void {
  if (signal.aborted) abort()
  signal.addEventListener("abort", abort)
  return () => signal.removeEventListener("abort", abort)
}

export const trustSettings = ({ ca_bundle, spki_pin, allow_private_endpoint }: Ctx["config"]["relay"]) =>
  JSON.stringify([ca_bundle, spki_pin, allow_private_endpoint])

async function connectSocket(ctx: Ctx, signal: AbortSignal): Promise<Transport> {
  const { endpoint, ca_bundle, spki_pin } = ctx.config.relay
  const enrollment = activeEnrollment(ctx)!
  const { host, port } = splitHostPort(enrollment.status === "leaving" ? enrollment.endpoint : endpoint!, 443)!
  const setup = new AbortController()
  const stopListening = onAbort(signal, () => setup.abort(signal.reason))
  const timer = setTimeout(
    () =>
      setup.abort(
        new DialError(
          "refused",
          `Connecting to ${host}:${port} took longer than 20 seconds. Check the address, and that this server's firewall lets it connect.`,
        ),
      ),
    SETUP_MS,
  )
  try {
    const ca = readCaBundle(ca_bundle, ctx.paths.home)
    const tls = await dialRelay({ host, port, alpn: "http/1.1", ca, pin: spki_pin, signal: setup.signal, from: "hortusd" })
    return { tls, socket: await upgrade(tls, `${host}:${port}`, setup.signal) }
  } catch (error) {
    throw error instanceof DialError ? new ConnectError({ kind: error.kind, message: error.message }) : error
  } finally {
    clearTimeout(timer)
    stopListening()
  }
}

function upgrade(tls: TLSSocket, at: string, signal: AbortSignal): Promise<WebSocket> {
  const options: ClientOptions & { closeTimeout: number } = {
    createConnection: () => tls,
    perMessageDeflate: false,
    allowSynchronousEvents: false,
    maxPayload: MAX_WS_MESSAGE,
    closeTimeout: CLOSE_MS,
  }
  const socket = new WebSocket(`wss://${at}/v1/tunnel`, "hrp.v1", options)
  return new Promise((resolve, reject) => {
    socket.on("open", () => resolve(socket))
    socket.on("error", (error) =>
      reject(new DialError("refused", `${at} didn't accept the connection (${error.message}). Check that it is the address of a hortus Relay.`)),
    )
    socket.on("unexpected-response", (request, response) => {
      const status = response.statusCode!
      const advice =
        status >= 400 && status < 500 && status !== 429
          ? "Check that it is the address of a hortus Relay, and that a proxy in between, if there is one, lets WebSocket connections through."
          : "It may be busy or restarting."
      reject(
        new ConnectError({
          kind: "http_status",
          status,
          retryAfterS: secondsUntil(response.headers["retry-after"]),
          message: `${at} refused the connection (HTTP ${status}). ${advice}`,
        }),
      )
      request.destroy()
    })
    onAbort(signal, () => {
      reject(signal.reason)
      socket.terminate()
    })
  })
}

export class RelayConnection {
  readonly authenticated: Promise<void>
  readonly closed: Promise<CloseCause>
  readonly offered: Capability[]
  readonly trusted: string
  connId = ""
  nodeId = ""
  rttMs: number | null = null
  relayOffers: ReadonlySet<Capability> = new Set()
  capabilities: ReadonlySet<Capability> = new Set()
  limits!: RelayLimits
  heartbeatMs = 0
  proven = false

  readonly #ctx: Ctx
  readonly #transport: Transport
  readonly #options: ConnectionOptions
  readonly #enrollment: ActiveEnrollment
  #resolveAuthenticated!: () => void
  #resolveClosed!: (cause: CloseCause) => void
  #step: "challenge" | "hello" | "open" = "challenge"
  #cause: CloseCause | null = null
  #tunnel: Tunnel | null = null
  #openedAt = 0
  #unansweredHeartbeat: number | null = null
  #heartbeatSentAt = 0
  #heartbeatsReceived: number[] = []
  #lastRevision = 0
  #routesUnanswered: { sentAt: number; heartbeat: number | null } | null = null
  #routesTimer: NodeJS.Timeout | undefined
  #reports: Reports = { policy: null, statuses: [] }
  #reportsTimer: NodeJS.Timeout | undefined
  #lastRequest = 0
  #unanswered = new Map<string, Request | null>()
  #waiting: Request[] = []
  #stepTimer: NodeJS.Timeout | undefined
  #heartbeatTimer: NodeJS.Timeout | undefined
  #silenceTimer: NodeJS.Timeout | undefined
  #closeTimer: NodeJS.Timeout | undefined

  constructor(ctx: Ctx, transport: Transport, options: ConnectionOptions, trusted: string) {
    this.#ctx = ctx
    this.#transport = transport
    this.#options = options
    this.#enrollment = activeEnrollment(ctx)!
    this.offered = options.capabilities
    this.trusted = trusted
    this.authenticated = new Promise((resolve) => (this.#resolveAuthenticated = resolve))
    this.closed = new Promise((resolve) => (this.#resolveClosed = resolve))
    this.#waitForRelay()
    const { socket } = transport
    socket.on("message", (data, isBinary) => this.#receive(data as Buffer, isBinary))
    socket.on("error", (error) => this.#end(this.#violation(error.message)))
    socket.on("close", (code) => this.#onClose(code))
  }

  get closing(): boolean {
    return this.#cause !== null
  }

  syncRoutes(routes: SyncRoutes): void {
    if (this.#cause) return
    this.#send("SYNC_ROUTES", routes)
    this.#lastRevision = routes.revision
    this.#routesUnanswered = { sentAt: performance.now(), heartbeat: null }
    this.#reports.statuses = []
    this.#expectRoutesReply(MAX_ROUTES_REPLY_MS)
  }

  get routesUnanswered(): boolean {
    return this.#routesUnanswered !== null
  }

  stopWaitingForRoutes(): void {
    this.#routesUnanswered = null
    clearTimeout(this.#routesTimer)
  }

  request<T extends RequestType>(type: T, body: Requests[T]): Promise<Reply<T>> {
    if (!this.capabilities.has(NEEDS[type]!)) throw new Error(`${type} needs ${NEEDS[type]}, which this connection didn't negotiate`)
    return new Promise((resolve, reject) => {
      if (this.#cause) return reject(new RequestError("closed", "The connection to the Relay is closing."))
      this.#waiting.push({ type, body, resolve: resolve as Request["resolve"], reject })
      this.#sendRequests()
    })
  }

  close(code: "daemon_shutdown" | "instance_leaving" | "drained"): Promise<CloseCause> {
    this.#end({ kind: "closed", code, message: "hortus closed the connection to the Relay.", detail: code }, { code })
    return this.closed
  }

  abort(): void {
    this.#breakOff({ kind: "lost", message: "The connection to the Relay was given up." })
  }

  #send<T extends keyof Sent | RequestType>(type: T, body: T extends keyof Sent ? Sent[T] : object): void {
    if (!this.#cause) this.#transport.socket.send(encodeFrame({ type: "CONTROL", control: { type, body } }))
  }

  #violation(broken: string): CloseCause {
    return { kind: "violation", message: `hortus didn't understand the Relay. ${UPDATE_BOTH}`, detail: broken }
  }

  #end(cause: CloseCause, goaway?: Sent["GOAWAY"]): void {
    if (this.#cause) return
    this.#cause = cause
    clearTimeout(this.#stepTimer)
    clearTimeout(this.#heartbeatTimer)
    clearTimeout(this.#silenceTimer)
    clearTimeout(this.#reportsTimer)
    this.stopWaitingForRoutes()
    this.#tunnel?.close()
    const given = [...this.#waiting, ...this.#unanswered.values()]
    this.#waiting = []
    this.#unanswered.clear()
    for (const request of given) {
      clearTimeout(request?.timer)
      request?.reject(new RequestError("closed", "The connection to the Relay closed before it answered."))
    }
    const code = [goaway?.code, cause.kind === "goaway" && cause.code].includes("protocol_violation") ? VIOLATION_CLOSE : NORMAL_CLOSE
    const { socket } = this.#transport
    if (!goaway || socket.readyState !== WebSocket.OPEN) return socket.close(code)
    socket.send(encodeFrame({ type: "CONTROL", control: { type: "GOAWAY", body: goaway } }))
    this.#closeTimer = setTimeout(() => socket.close(code), goaway.code === "instance_leaving" ? LEAVING_MS : GOAWAY_MS)
  }

  #breakOff(cause: CloseCause): void {
    this.#end(cause)
    this.#transport.socket.terminate()
  }

  #onClose(code: number): void {
    if (code === VIOLATION_CLOSE) this.#endByRelay({ code: "protocol_violation", message: null, by_conn_id: null })
    this.#end({ kind: "lost", message: "The connection to the Relay was lost.", detail: `close code ${code}` })
    clearTimeout(this.#closeTimer)
    const cause = this.#cause!
    const left = cause.kind === "closed" && cause.code === "instance_leaving" && code === LEFT_CLOSE
    this.#resolveClosed(left ? { kind: "left", message: "The Relay deleted what it had of this server." } : cause)
  }

  #endByRelay({ code, message, by_conn_id }: Goaway): void {
    const reason = GOAWAYS[code] ?? "The Relay closed the connection."
    this.#end({ kind: "goaway", code, byConnId: by_conn_id, message: `${reason}${says(message)}`, detail: code })
  }

  #waitForRelay(): void {
    clearTimeout(this.#stepTimer)
    const refused: CloseCause = { kind: "refused", message: "The Relay accepted the connection but didn't answer within 10 seconds." }
    this.#stepTimer = setTimeout(() => this.#end(refused), STEP_MS)
  }

  #receive(data: Buffer, isBinary: boolean): void {
    if (this.#cause) return
    this.#silenceTimer?.refresh()
    this.#handle(() => {
      if (!isBinary) throw new ProtocolViolation("it sent a text message")
      const frame = decodeFrame(data)
      if (frame.type === "CONTROL") this.#onControl(frame.control)
      else if (this.#tunnel && this.#lastRevision > 0) this.#tunnel.receive(frame)
      else throw new ProtocolViolation(`it sent ${frame.type} before it had any routes`)
      if (this.#transport.socket.bufferedAmount > MAX_UNREAD) {
        this.#breakOff({ kind: "lost", message: "The connection to the Relay was lost: the Relay stopped reading what hortus sent." })
      }
    })
  }

  #handle(task: () => void): void {
    try {
      task()
    } catch (error) {
      if (error instanceof ProtocolViolation) {
        return this.#end(this.#violation(error.message), { code: "protocol_violation", message: cleanText(error.message) })
      }
      console.error("hortusd: a message from the relay could not be handled", error)
      this.#end({ kind: "lost", message: "hortus closed the connection to the Relay after an error of its own.", detail: (error as Error).message })
    }
  }

  #onControl({ type, body }: ControlFrame): void {
    if (type === "GOAWAY") return this.#endByRelay(parseBody(goaway, body))
    if (this.#step === "challenge" && type === "AUTH_CHALLENGE") return this.#onChallenge(parseBody(authChallenge, body))
    if (this.#step === "hello" && type === "AUTH_OK") return this.#onAuthOk(body)
    if (this.#step === "hello" && type === "AUTH_ERROR") {
      const { code, message, retry_after_s } = parseBody(authError, body)
      return this.#end({ kind: "auth_error", code, retryAfterS: retry_after_s, message: `${AUTH_ERRORS[code]}${says(message)}` })
    }
    const needs = NEEDS[type]
    if (this.#step !== "open") throw new ProtocolViolation(`it sent ${type} during the handshake`)
    if (needs && !this.capabilities.has(needs)) throw new ProtocolViolation(`it sent ${type} without ${needs}`)
    switch (type) {
      case "HEARTBEAT":
        return this.#onHeartbeat(parseBody(heartbeat, body))
      case "HEARTBEAT_ACK":
        return this.#onHeartbeatAck(parseBody(heartbeat, body))
      case "ACME_DNS01_ACK":
      case "ACME_DNS01_CLEAR_ACK":
      case "CACHE_PURGE_ACK":
        return this.#onReply(type, body)
      case "CUSTOM_DOMAIN_VERIFY_ACK":
        this.#report()
        return this.#onReply(type, body)
      case "SYNC_ROUTES_ACK":
        return this.#onRoutesReply(parseBody(syncRoutesAck, this.capabilities.has("custom_domains") ? body : { ...body, custom_domains: [] }))
      case "PLAN_UPDATE":
        this.#reports.policy = parsePolicy(body, this.#ctx.config.relay.allow_private_endpoint)
        return this.#reportSoon()
      case "DRAIN":
        return this.#deliver({ type, body: parseBody(drain, body) })
      case "EDGE_TLS_STATUS":
        return this.#onEdgeStatus(body)
      default:
        throw new ProtocolViolation(`it sent ${type}, which isn't allowed here`)
    }
  }

  #deliver(message: RelayMessage): void {
    this.#options.onMessage(message, this)
  }

  #onRoutesReply(body: SyncRoutesAck): void {
    if (body.revision > this.#lastRevision) throw new ProtocolViolation(`it answered SYNC_ROUTES revision ${body.revision}, which hortus never sent`)
    if (body.revision < this.#lastRevision || !this.#routesUnanswered) return
    this.stopWaitingForRoutes()
    if (this.#reports.policy) Object.assign(this.#reports.policy, body.policy)
    this.#deliver({ type: "SYNC_ROUTES_ACK", body })
  }

  #onEdgeStatus(body: object): void {
    if (!this.capabilities.has("l7_public_edge")) return
    const status = edgeTlsStatus.safeParse(body)
    if (!status.success) return console.warn("hortusd: ignored a malformed EDGE_TLS_STATUS from the relay:", mistakesIn(status.error))
    if (status.data.hostname_kind === "custom_domain" && !this.capabilities.has("custom_domains")) return
    if (this.#routesUnanswered) return
    if (this.#reports.statuses.push(status.data) > MAX_HELD_STATUSES) {
      throw new ProtocolViolation(`it sent more than ${MAX_HELD_STATUSES} EDGE_TLS_STATUS within a second`)
    }
    this.#reportSoon()
  }

  #reportSoon(): void {
    if (!this.#reportsTimer) this.#report()
  }

  #report(): void {
    clearTimeout(this.#reportsTimer)
    this.#reportsTimer = undefined
    const body = this.#reports
    if (!body.policy && body.statuses.length === 0) return
    this.#reports = { policy: null, statuses: [] }
    this.#reportsTimer = setTimeout(() => this.#handle(() => this.#report()), REPORTS_APART_MS)
    this.#deliver({ type: "REPORTS", body })
  }

  #onChallenge(challenge: Challenge | null): void {
    if (!challenge) return this.#end({ kind: "wrong_protocol", message: AUTH_ERRORS.protocol_unsupported })
    const difference = Math.abs(Math.floor(Date.now() / 1000) - challenge.server_time)
    if (difference > CLOCK_WARNING_S) console.warn(`hortusd: this server's clock and the relay's differ by ${difference} seconds`)
    if (difference > MAX_CLOCK_DIFFERENCE_S) {
      return this.#end({
        kind: "clock",
        message: `This server's clock and the Relay's differ by ${difference} seconds. Set this server's clock, for example with NTP.`,
      })
    }
    const { instance_id, public_key } = this.#enrollment
    this.connId = newConnId(this.#ctx)
    this.nodeId = challenge.relay_id
    this.#send("HELLO", {
      protocol: PROTOCOL,
      instance_id,
      daemon_version: version,
      transport: "ws",
      pubkey: public_key,
      signature: signHello(identityKey(this.#ctx, this.#enrollment), {
        instanceId: instance_id,
        relayId: challenge.relay_id,
        nonce: challenge.nonce,
        serverTime: challenge.server_time,
        connId: this.connId,
        exporter: this.#transport.tls.exportKeyingMaterial(32, "EXPORTER-Channel-Binding", Buffer.alloc(0)),
      }),
      conn_id: this.connId,
      replacing_conn_id: this.#options.replacing,
      capabilities: this.offered,
    })
    this.#step = "hello"
    this.#waitForRelay()
  }

  #onAuthOk(body: object): void {
    if (this.#enrollment.status === "leaving") {
      this.#resolveAuthenticated()
      return void this.close("instance_leaving")
    }
    const ok = parseBody(authOk, body)
    const policy = parsePolicy(body, this.#ctx.config.relay.allow_private_endpoint)
    const mismatch = this.#mismatch(ok)
    if (mismatch) return this.#end({ kind: "config_mismatch", message: mismatch }, { code: "config_mismatch" })
    if (!ok.capabilities.includes("tls_alpn01")) {
      const message = "The Relay is too old to help hortus get certificates. Ask the Relay's operator to update it."
      return this.#end({ kind: "missing_capability", message }, { code: "protocol_violation", message: "tls_alpn01 is missing from capabilities" })
    }
    this.#ctx.db.tx(() => {
      savePolicy(this.#ctx, policy)
      markJoined(this.#ctx)
    })
    this.relayOffers = new Set(ok.capabilities)
    const negotiated = ok.capabilities.filter((capability) => this.offered.includes(capability))
    this.capabilities = new Set(negotiated.filter((capability) => capability !== "custom_domains" || negotiated.includes("l7_public_edge")))
    this.limits = ok.limits
    this.heartbeatMs = ok.heartbeat_interval_s * 1000
    this.#step = "open"
    this.#openedAt = performance.now()
    this.#tunnel = new Tunnel(this.#transport.socket, ok.max_concurrent_streams, (stream) => this.#options.onStream(stream, this))
    clearTimeout(this.#stepTimer)
    this.#silenceTimer = setTimeout(() => this.#onSilence(), SILENT_HEARTBEATS * this.heartbeatMs)
    this.#scheduleHeartbeat()
    this.#resolveAuthenticated()
  }

  #mismatch(ok: AuthOk): string | null {
    const consoleHost = new URL(this.#ctx.config.console.base_url).hostname
    const web = this.#ctx.config.web.base_domain
    if (ok.instance_id !== this.#enrollment.instance_id) {
      return `The Relay takes this server for "${ok.instance_id}", but it is enrolled as "${this.#enrollment.instance_id}". Enroll it again.`
    }
    if (ok.console_host !== consoleHost) {
      return `The Relay has the Console at ${ok.console_host}, but console.base_url says ${consoleHost}. Make them the same, then restart hortusd.`
    }
    if (ok.web_base_domain !== web) {
      return `The Relay has web apps under ${ok.web_base_domain ?? "no domain"}, but web.base_domain says ${web ?? "null"}. Make them the same, then restart hortusd.`
    }
    return null
  }

  #scheduleHeartbeat(): void {
    this.#heartbeatTimer = setTimeout(() => {
      this.#heartbeatSentAt = performance.now()
      this.#unansweredHeartbeat = Math.floor(this.#heartbeatSentAt)
      this.#send("HEARTBEAT", { ts: this.#unansweredHeartbeat })
      if (this.#routesUnanswered) this.#routesUnanswered.heartbeat ??= this.#unansweredHeartbeat
    }, this.heartbeatMs)
  }

  #onHeartbeat({ ts }: { ts: number }): void {
    const now = performance.now()
    this.#heartbeatsReceived.push(now)
    if (this.#heartbeatsReceived.length > MAX_HEARTBEATS && now - this.#heartbeatsReceived.shift()! < this.heartbeatMs) {
      throw new ProtocolViolation(`it sent more than ${MAX_HEARTBEATS} heartbeats in ${this.heartbeatMs / 1000} seconds`)
    }
    this.#send("HEARTBEAT_ACK", { ts })
  }

  #onHeartbeatAck({ ts }: { ts: number }): void {
    if (ts !== this.#unansweredHeartbeat) return
    this.#unansweredHeartbeat = null
    const isFirst = this.rttMs === null
    this.rttMs = Math.round(performance.now() - this.#heartbeatSentAt)
    if (isFirst) this.#options.onFirstRtt()
    this.#scheduleHeartbeat()
    const routes = this.#routesUnanswered
    if (routes?.heartbeat === ts) this.#expectRoutesReply(Math.min(ROUTES_REPLY_MS, routes.sentAt + MAX_ROUTES_REPLY_MS - performance.now()))
    if (this.proven || ts - this.#openedAt <= PROVEN_MS) return
    this.proven = true
    this.#options.onProven(this)
  }

  #expectRoutesReply(ms: number): void {
    clearTimeout(this.#routesTimer)
    const unanswered: CloseCause = { kind: "unanswered", message: "The Relay didn't confirm the list of addresses it serves for hortus in time." }
    this.#routesTimer = setTimeout(() => this.#end(unanswered, { code: "drained" }), ms)
  }

  #onSilence(): void {
    const seconds = (SILENT_HEARTBEATS * this.heartbeatMs) / 1000
    this.#breakOff({ kind: "silent", message: `The connection to the Relay was lost: nothing arrived for ${seconds} seconds.` })
  }

  #sendRequests(): void {
    while (this.#waiting.length > 0 && this.#unanswered.size < MAX_UNANSWERED) {
      const request = this.#waiting.shift()!
      const id = String(++this.#lastRequest)
      request.timer = setTimeout(() => this.#giveUp(id, request), REPLY_MS[request.type])
      this.#unanswered.set(id, request)
      this.#send(request.type, { req_id: id, ...request.body })
    }
  }

  #giveUp(id: string, request: Request): void {
    this.#unanswered.set(id, null)
    request.reject(new RequestError("timeout", `The Relay didn't answer in time when hortus asked it to ${ASKS[request.type]}.`))
    if ([...this.#unanswered.values()].filter((waiting) => waiting === null).length < MAX_UNANSWERED) return
    this.#end({ kind: "unanswered", message: `The Relay left ${MAX_UNANSWERED} requests unanswered.` }, { code: "drained" })
  }

  #onReply(type: ControlType, body: object): void {
    const { req_id } = parseBody(replyId, body)
    const request = this.#unanswered.get(req_id)
    if (request) this.#settle(request, type, body)
    if (this.#unanswered.delete(req_id)) this.#sendRequests()
  }

  #settle(request: Request, type: ControlType, body: object): void {
    clearTimeout(request.timer)
    const expected = replies[request.type]
    const reply = expected.schema.safeParse(body)
    const asked: Record<string, unknown> = request.body
    const answered: Record<string, unknown> = reply.data ?? {}
    const aboutAnother = ["site_id", "custom_domain"].some((key) => key in answered && answered[key] !== asked[key])
    if (type !== expected.type || !reply.success || aboutAnother) {
      console.warn(`hortusd: the relay sent a malformed answer to ${request.type}${reply.error ? `: ${mistakesIn(reply.error)}` : ""}`)
      return request.reject(
        new RequestError("malformed", `hortus didn't understand the Relay's answer when it asked the Relay to ${ASKS[request.type]}. ${UPDATE_BOTH}`),
      )
    }
    if (reply.data.ok) return request.resolve(reply.data)
    const { error, message } = reply.data
    console.warn(`hortusd: the relay refused ${request.type} (${error})`)
    request.reject(new RequestError("refused", `The Relay refused to ${ASKS[request.type]}.${says(message)}`, error))
  }
}
