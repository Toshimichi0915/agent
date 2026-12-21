import { request, type IncomingMessage } from "node:http"
import type { TLSSocket } from "node:tls"
import { z } from "zod"

import { splitHostPort } from "../config.ts"
import { conflict } from "../errors.ts"
import { DialError, dialRelay, keyPin } from "./dial.ts"
import { hex, hostName, integer, label, nameProblem, optional, optionalText, says, secondsUntil, text, url } from "./grammar.ts"
import { enrollMac, tokenId, tokenProof } from "./identity.ts"
import type { Login } from "./store.ts"

const ANSWER_MS = 30_000
const MAX_ANSWER_BYTES = 128 * 1024
const MAX_LOGIN_S = 3600
const SLOW_DOWN_MS = 5_000
const LONG_WAIT_MS = 60_000

export type Relay = { endpoint: string; ca: string[] | null; pin: string | null }
export type Server = { publicKey: string; version: string; name: string | undefined }
export type Enrollment = { answer: Record<string, unknown>; pin: string | null }
type Way = "token" | "login"
type Answer = { status: number; body: Buffer; mac: string | null; retryAfterS: number; key: string }

export class Refusal extends Error {
  readonly status: number
  readonly retryAfterS: number

  constructor(status: number, message: string, retryAfterS = 0) {
    super(message)
    this.status = status
    this.retryAfterS = retryAfterS
  }
}

const enrolled = z.object({ instance_id: label, console_host: hostName, web_base_domain: optional(hostName), relay_spki_pin: optional(hex(32)) })
const started = z.object({
  device_code: z.string().regex(/^[\x21-\x7e]{1,256}$/),
  user_code: text.min(1),
  verification_url: url,
  interval_s: integer,
  expires_in_s: integer,
})

async function post({ endpoint, ca, pin }: Relay, path: string, body: object): Promise<Answer> {
  const { host, port } = splitHostPort(endpoint, 443)!
  const late = new AbortController()
  const timer = setTimeout(() => late.abort(new DialError("refused", `${endpoint} didn't answer within ${ANSWER_MS / 1000} seconds. Try again.`)), ANSWER_MS)
  let connected: TLSSocket | undefined
  try {
    const socket = (connected = await dialRelay({ host, port, alpn: "http/1.1", ca, pin, signal: late.signal, from: "command" }))
    const key = pin ?? keyPin(socket)
    const json = JSON.stringify(body)
    const headers = { host: endpoint, "content-type": "application/json", "content-length": Buffer.byteLength(json) }
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const asking = request({ method: "POST", path, headers, createConnection: () => socket, signal: late.signal })
      asking.on("response", resolve).on("error", reject).end(json)
    })
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      chunks.push(chunk)
      size += chunk.length
      if (size > MAX_ANSWER_BYTES)
        throw new Refusal(response.statusCode!, `${endpoint} sent far too long an answer, so it isn't a hortus relay. Check the address.`)
    }
    return {
      status: response.statusCode!,
      body: Buffer.concat(chunks),
      mac: response.headers["hortus-enroll-mac"]?.toString() ?? null,
      retryAfterS: secondsUntil(response.headers["retry-after"]) ?? 0,
      key,
    }
  } catch (error) {
    late.signal.throwIfAborted()
    if (error instanceof DialError || error instanceof Refusal) throw error
    const { code, message } = error as NodeJS.ErrnoException
    throw new DialError("refused", `${endpoint} broke off the connection before it had answered (${code ?? message}). Try again.`)
  } finally {
    clearTimeout(timer)
    connected?.destroy()
  }
}

function membersOf(body: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body.toString("utf8"))
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const NOT_OFFERED: Record<Way, string> = {
  token: "doesn't enroll servers with a token. Try `hortus relay login`, or ask its operator how to enroll.",
  login:
    "doesn't enroll servers through the browser. If its operator gave you a token, run `hortus relay enroll --token`. Otherwise `hortus relay enroll` prints a key for the relay's configuration.",
}

function refusal(endpoint: string, way: Way, { status, body, retryAfterS }: Answer): Refusal {
  const message = says(optionalText.parse(membersOf(body)?.message))
  const refused = (problem: string) => new Refusal(status, `${problem}${message}`, retryAfterS)
  if (status === 400) return refused(`${endpoint} didn't understand the request (HTTP 400). Update hortus or the relay.`)
  if (status === 401 && way === "token")
    return refused("The relay didn't accept the token. It may be mistyped, expired or already used. Get a new one and try again.")
  if (status === 404 || status === 501) return refused(`${endpoint} ${NOT_OFFERED[way]}`)
  if (status === 409) return refused(`${endpoint} already has an enrollment with this key.`)
  if (status === 429) {
    const minutes = Math.ceil(retryAfterS / 60)
    return refused(`${endpoint} limits how often servers may enroll. Try again ${minutes > 1 ? `in ${minutes} minutes` : "in a minute"}.`)
  }
  if (status >= 500) return refused(`${endpoint} has a problem of its own (HTTP ${status}). Try again in a few minutes.`)
  return refused(`${endpoint} answered with HTTP ${status}, which a hortus relay doesn't do. Check the address.`)
}

const unusable = (endpoint: string, error?: z.ZodError) =>
  conflict(
    `${endpoint} sent an answer that hortus can't use${error ? ` (${error.issues[0]!.path.join(".")} is missing or wrong)` : ""}. Check the address, or update hortus or the relay.`,
  )

export function namesIn(answer: Record<string, unknown>, endpoint: string): z.output<typeof enrolled> {
  const { data, error } = enrolled.safeParse(answer)
  if (!data) throw unusable(endpoint, error)
  const problem = nameProblem({ relay: splitHostPort(endpoint, 443)!.host, console: data.console_host, web: data.web_base_domain })
  if (problem) throw conflict(`The relay gave this server names that hortus can't use. ${problem}`)
  return data
}

function accepted({ endpoint, pin }: Relay, answer: Record<string, unknown>, key: string): Enrollment {
  const { relay_spki_pin } = namesIn(answer, endpoint)
  if (relay_spki_pin && relay_spki_pin !== key) {
    throw conflict(
      `${endpoint} says that its key is ${relay_spki_pin}, but the certificate of this connection has another one. The relay is set up wrongly, or something is intercepting the connection. Ask its operator.`,
    )
  }
  return { answer, pin: pin ?? relay_spki_pin }
}

const about = ({ publicKey, version, name }: Server) => ({ instance_pubkey: publicKey, hortusd_version: version, ...(name && { preferred_slug: name }) })

export async function enrollWithToken(relay: Relay, token: string, server: Server): Promise<Enrollment> {
  const proof = { token_id: tokenId(token), token_proof: tokenProof(token, server.publicKey) }
  const answer = await post(relay, "/v1/enroll", { ...proof, ...about(server) })
  if (answer.status !== 200) throw refusal(relay.endpoint, "token", answer)
  if (answer.mac !== enrollMac(token, server.publicKey, answer.body)) {
    throw conflict(
      `The answer of ${relay.endpoint} doesn't prove that it knows the token. Something between this server and the relay may have changed it, or the address isn't the relay's.`,
    )
  }
  const members = membersOf(answer.body)
  if (!members) throw unusable(relay.endpoint)
  return accepted(relay, members, answer.key)
}

export async function startLogin(relay: Relay, server: Server): Promise<Login> {
  const answer = await post(relay, "/v1/enroll/start", about(server))
  if (answer.status !== 200) throw refusal(relay.endpoint, "login", answer)
  const { data, error } = started.safeParse(membersOf(answer.body) ?? {})
  if (!data) throw unusable(relay.endpoint, error)
  const { expires_in_s, ...login } = data
  return { ...login, expires: new Date(Date.now() + Math.min(expires_in_s, MAX_LOGIN_S) * 1000).toISOString() }
}

export async function checkLogin(relay: Relay, { device_code }: Login): Promise<Enrollment | "pending" | "expired" | "denied"> {
  const answer = await post(relay, "/v1/enroll/poll", { device_code })
  if (answer.status !== 200) throw refusal(relay.endpoint, "login", answer)
  const members = membersOf(answer.body)
  if (!members) throw unusable(relay.endpoint)
  if (members.status === "approved") return accepted(relay, members, answer.key)
  return members.status === "expired" || members.status === "denied" ? members.status : "pending"
}

const willPass = (error: unknown) =>
  error instanceof Refusal ? error.status >= 500 && error.status !== 501 : error instanceof DialError && error.kind === "refused"

export async function awaitApproval(relay: Relay, login: Login, onLongWait: (until: Date) => void): Promise<Enrollment | "expired" | "denied"> {
  const expires = Date.parse(login.expires)
  let intervalMs = Math.min(Math.max(login.interval_s, 1), 60) * 1000
  for (let waitMs = intervalMs; ;) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, Math.max(expires - Date.now(), 0))))
    if (Date.now() >= expires) return "expired"
    waitMs = intervalMs
    try {
      const outcome = await checkLogin(relay, login)
      if (outcome !== "pending") return outcome
    } catch (error) {
      if (error instanceof Refusal && error.status === 429) {
        waitMs = Math.max(error.retryAfterS * 1000, intervalMs)
        if (waitMs > LONG_WAIT_MS) onLongWait(new Date(Math.min(Date.now() + waitMs, expires)))
        intervalMs += SLOW_DOWN_MS
      } else if (!willPass(error)) throw error
    }
  }
}
