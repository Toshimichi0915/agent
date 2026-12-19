import type { KeyObject, X509Certificate } from "node:crypto"
import type { SecureContext } from "node:tls"
import { Client, crypto, type Authorization, type Order } from "acme-client"
import { getProxyForUrl } from "proxy-from-env"
import { Agent, buildConnector, fetch } from "undici"
import { z } from "zod"

import { sleep } from "../abortable.ts"
import type { Ctx } from "../context.ts"
import { readCapped } from "../net/http.ts"
import { serverContext } from "./certificates.ts"
import { version } from "./connection.ts"
import { certificatesIn, connectThrough, DialError, readCaBundle, trustedRoots } from "./dial.ts"
import { cleanText, hostName, secondsUntil } from "./grammar.ts"
import { acmeAccount, newTlsKey, openKey } from "./store.ts"

const FIRST_POLL_MS = 1_000
const LAST_POLL_MS = 10_000
const MAX_ANSWER_BYTES = 1024 * 1024
const MIN_RSA_BITS = 3072
const MAX_DETAIL_BYTES = 2000
const NO_TIMEOUTS = { headersTimeout: 0, bodyTimeout: 0 }
const UNFINISHED = ["pending", "processing"]

export type Authority = { directoryUrl: string; ca: string[] | null; accountKey: KeyObject; accountUrl: string | null }
export type ChallengeType = "tls-alpn-01" | "dns-01"
export type Issuing = { url: string; key: KeyObject }
export type Certificate = { key: KeyObject; chain: string; notBefore: Date; notAfter: Date }

export class OrderError extends Error {
  readonly code: string
  readonly retryAfterS: number | null

  constructor(code: string, message: string, retryAfterS: number | null = null) {
    super(message)
    this.code = code
    this.retryAfterS = retryAfterS
  }
}

export function configuredAuthority(ctx: Ctx): Authority {
  const { directory_url, ca_bundle } = ctx.config.relay.acme
  const { encrypted_private_key, account_url } = acmeAccount(ctx)!
  return {
    directoryUrl: directory_url,
    ca: readCaBundle(ca_bundle, ctx.paths.home),
    accountKey: openKey(ctx, encrypted_private_key),
    accountUrl: account_url,
  }
}

type Problem = { type?: string; detail?: string; instance?: string }
const codeOf = (problem: Problem | undefined) => /^urn:ietf:params:acme:error:(\w{1,64})$/.exec(problem?.type ?? "")?.[1]
const detailOf = (problem: Problem | undefined, otherwise: string) => cleanText(String(problem?.detail ?? otherwise), MAX_DETAIL_BYTES)

type Answer = { status: number; headers: Record<string, string>; data: any }
type Internals = {
  http: { request(url: string, method: string, options?: { data?: object }): Promise<Answer> }
  api: { apiRequest(url: string, payload: null, validStatusCodes: number[]): Promise<Answer> }
}
type AcmeClient = Client & Internals

async function withClient<T>(authority: Authority, signal: AbortSignal, use: (client: AcmeClient) => Promise<T>): Promise<T> {
  const { directoryUrl, accountKey, accountUrl } = authority
  const proxy = getProxyForUrl(directoryUrl)
  const connect = buildConnector({ ca: authority.ca ?? trustedRoots(), timeout: 0, allowH2: false })
  const throughProxy: buildConnector.connector = (options, done) =>
    void connectThrough(proxy, `${options.hostname}:${options.port || 443}`, signal).then(
      (httpSocket) => connect({ ...options, httpSocket }, done),
      (error: Error) => done(error, null),
    )
  const dispatcher = new Agent({ ...NO_TIMEOUTS, connect: proxy ? throughProxy : connect })
  const client = new Client({ directoryUrl, accountKey: pem(accountKey), accountUrl: accountUrl ?? undefined }) as AcmeClient
  client.http.request = (url, method, { data } = {}) => ask(url, method, data, dispatcher, signal)
  try {
    return await use(client)
  } finally {
    await dispatcher.destroy()
  }
}

async function ask(url: string, method: string, data: object | undefined, dispatcher: Agent, signal: AbortSignal): Promise<Answer> {
  const { protocol, host } = new URL(url)
  if (protocol !== "https:") throw new OrderError("insecure", `The certificate authority uses an address without https (${cleanText(url)}).`)
  const headers = { "content-type": "application/jose+json", "user-agent": `hortus/${version}` }
  const exchange = async () => {
    const response = await fetch(url, { method, headers, body: data && JSON.stringify(data), redirect: "manual", dispatcher, signal })
    return { response, text: (await readCapped(response, MAX_ANSWER_BYTES)).data.toString("utf8") }
  }
  const { response, text } = await exchange().catch((error: Error) => {
    signal.throwIfAborted()
    const cause = error.cause as NodeJS.ErrnoException | undefined
    if (cause instanceof DialError) throw new OrderError("unreachable", `The certificate authority ${host} can't be reached. ${cause.message}`)
    throw new OrderError("unreachable", `The certificate authority ${host} can't be reached (${cause?.code ?? cause?.message ?? error.message}).`)
  })
  const isJson = /^application\/([a-z.]+\+)?json\b/.test(response.headers.get("content-type") ?? "")
  const answer = { status: response.status, headers: Object.fromEntries(response.headers), data: isJson ? parsed(text) : text }
  const problem = codeOf(answer.data)
  if (response.ok || problem === "badNonce") return answer
  const visit = problem === "userActionRequired" && answer.data.instance ? ` (to go on, open ${cleanText(String(answer.data.instance))})` : ""
  throw new OrderError(
    response.status === 429 ? "rateLimited" : (problem ?? `http_${response.status}`),
    `The certificate authority ${host} answered: ${detailOf(answer.data, `HTTP ${response.status}`)}${visit}`,
    secondsUntil(response.headers.get("retry-after")),
  )
}

function parsed(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

const pem = (key: KeyObject) => key.export({ format: "pem", type: "pkcs8" }) as string

export const register = (authority: Authority, signal: AbortSignal): Promise<string> =>
  withClient(authority, signal, async (client) => {
    await client.createAccount({ termsOfServiceAgreed: true })
    return client.getAccountUrl()
  })

export const caaIdentities = (authority: Authority, signal: AbortSignal): Promise<string[]> =>
  withClient(authority, signal, async (client) => {
    const { data } = await client.http.request(authority.directoryUrl, "GET")
    return z.array(hostName).catch([]).parse(data?.meta?.caaIdentities)
  })

export type OrderOptions = {
  name: string
  challenge: ChallengeType
  issuing: Issuing | null
  signal: AbortSignal
  onIssuing(issuing: Issuing): void
  prove(answer: string, authorization: Authorization): Promise<() => void>
}

export const obtain = (authority: Authority, options: OrderOptions): Promise<Certificate> =>
  withClient(authority, options.signal, async (client) => {
    const { name, issuing, signal, onIssuing } = options
    let order = issuing ? await resumed(client, issuing) : await authorized(client, options)
    const key = issuing?.key ?? newTlsKey()
    if (order.status === "ready") {
      if (!issuing) onIssuing({ url: order.url, key })
      const [, request] = await crypto.createCsr({ altNames: [name] }, pem(key))
      order = await client.finalizeOrder(order, request)
    }
    order = await finished(order, () => client.getOrder(order), signal)
    if (order.status !== "valid") {
      const { error } = order as { error?: Problem }
      throw new OrderError(codeOf(error) ?? "invalid", `The certificate authority didn't issue a certificate for ${name}: ${detailOf(error, order.status)}`)
    }
    const chain = await download(client, order.certificate!, authority.ca)
    serverContext(pem(key), chain)
    const [leaf] = certificatesIn(chain)
    return { key, chain, notBefore: leaf!.validFromDate, notAfter: leaf!.validToDate }
  })

async function resumed(client: AcmeClient, { url }: Issuing): Promise<Order> {
  const gone = new OrderError("gone", "The certificate authority no longer has the order.")
  const order = await client.getOrder({ url } as Order).catch((error) => {
    throw error instanceof OrderError && ["http_404", "malformed", "unauthorized"].includes(error.code) ? gone : error
  })
  if (order.status === "invalid" || order.status === "pending") throw gone
  return order
}

async function authorized(client: AcmeClient, { name, challenge: type, signal, prove }: OrderOptions): Promise<Order> {
  const order = await client.createOrder({ identifiers: [{ type: "dns", value: name }] })
  const authorization = async () => (await client.getAuthorizations(order))[0]!
  let current = await authorization()
  if (current.status === "pending") {
    const challenge = current.challenges.find((offered) => (offered.type as ChallengeType) === type)
    if (!challenge) throw new OrderError(`${type}_failed`, `The certificate authority doesn't offer the check that hortus needs for ${name} (${type}).`)
    const withdraw = await prove(await client.getChallengeKeyAuthorization(challenge), current)
    try {
      await client.completeChallenge(challenge)
      current = await finished(current, authorization, signal)
    } finally {
      withdraw()
    }
  }
  if (current.status !== "valid") {
    const problem = current.challenges.map(({ error }) => error as Problem | undefined).find((error) => error?.detail)
    const code = codeOf(problem) === "caa" ? "caa" : `${type}_failed`
    throw new OrderError(code, `The certificate authority couldn't check ${name}: ${detailOf(problem, current.status)}`)
  }
  return finished(order, () => client.getOrder(order), signal)
}

async function finished<T extends { status: string }>(item: T, refresh: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let wait = FIRST_POLL_MS; UNFINISHED.includes(item.status); wait = Math.min(wait * 2, LAST_POLL_MS)) {
    await sleep(wait, signal)
    item = await refresh()
  }
  return item
}

async function download(client: AcmeClient, url: string, bundle: string[] | null): Promise<string> {
  const usual = await client.api.apiRequest(url, null, [200])
  const others = [...(usual.headers.link ?? "").matchAll(/<([^>]+)>;[^<]*\brel="?alternate\b/g)].map(([, link]) => new URL(link!, url).href)
  const roots = [...(bundle ?? []), ...trustedRoots()].flatMap(certificatesIn)
  for (let chain: string = usual.data; ; chain = (await client.api.apiRequest(others.shift()!, null, [200])).data) {
    const certificates = certificatesIn(chain)
    if (certificates.length > 0 && hasStrongAuthorities(certificates, roots)) return certificates.join("")
    if (others.length === 0) break
  }
  throw new OrderError(
    "weak_chain",
    `The certificate authority only offers certificates that depend on a weak key (an ECDSA key other than P-384, or RSA under ${MIN_RSA_BITS} bits), which browsers stop trusting. Choose another one with relay.acme.directory_url.`,
  )
}

function hasStrongAuthorities([leaf, ...authorities]: X509Certificate[], roots: X509Certificate[]): boolean {
  const last = authorities.at(-1) ?? leaf!
  const root = roots.find((candidate) => last.checkIssued(candidate) && last.verify(candidate.publicKey))
  return [...authorities, ...(root ? [root] : [])].every(({ publicKey }) => {
    const { asymmetricKeyType, asymmetricKeyDetails } = publicKey
    if (asymmetricKeyType === "ec") return asymmetricKeyDetails!.namedCurve === "secp384r1"
    return asymmetricKeyType === "rsa" && asymmetricKeyDetails!.modulusLength! >= MIN_RSA_BITS
  })
}

export async function validationContext(authorization: Authorization, answer: string): Promise<SecureContext> {
  const [key, certificate] = await crypto.createAlpnCertificate(authorization, answer, pem(newTlsKey()))
  return serverContext(key, certificate)
}
