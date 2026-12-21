import "reflect-metadata"

import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from "node:crypto"
import { once } from "node:events"
import { createServer, type Server } from "node:https"
import type { AddressInfo } from "node:net"
import type { Duplex } from "node:stream"
import { connect } from "node:tls"
import { Pkcs10CertificateRequest, SubjectAlternativeNameExtension, X509Certificate } from "@peculiar/x509"

import type { Purpose } from "../src/daemon/relay/frames.ts"
import { createFakeCa, type FakeCa } from "./fake-ca.ts"

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const ACME_IDENTIFIER = "1.3.6.1.5.5.7.1.31"
const ALTERNATIVE_NAMES = "2.5.29.17"
const ERROR = "urn:ietf:params:acme:error:"

type Status = "pending" | "ready" | "processing" | "valid" | "invalid"
type ChallengeType = "tls-alpn-01" | "dns-01"
type Payload = Record<string, any>
export type Internet = { txt(fqdn: string): string[]; open(visit: { purpose: Purpose; name: string }): Duplex }
export type FakeAnswer = { status: number; headers?: Record<string, string>; body?: object | string }
type Reaction = FakeAnswer | "hang" | "drop"
export type FakeOrder = {
  id: number
  name: string
  account: number
  status: Status
  authorization: Status
  challenge: ChallengeType | null
  error: string | null
  token: string
  certificateKey: string | null
  chains: string[]
}

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest()
export const problem = (status: number, type: string, detail: string, headers = {}): FakeAnswer => ({
  status,
  headers,
  body: { type: `${ERROR}${type}`, detail },
})

export class FakeAcme {
  readonly violations: string[] = []
  readonly orders: FakeOrder[] = []
  readonly asked: { name: string; at: number }[] = []
  readonly accounts: JsonWebKey[] = []
  readonly requests: string[] = []
  readonly bodies: string[] = []
  readonly root: FakeCa
  readonly directoryUrl: string
  readonly internet: Internet
  busy = 0
  hanging = 0

  offers: ChallengeType[] = ["tls-alpn-01", "dns-01"]
  validityMs = 90 * DAY_MS
  issuers: FakeCa[]
  refuses: string | null = null
  refusalType = "unauthorized"
  onRequest: (path: string, payload: Payload | null) => Reaction | null | undefined = () => null
  onValidation: (order: FakeOrder) => Promise<void> | void = () => {}

  readonly #server: Server
  readonly #nonces = new Set<string>()

  constructor(server: Server, internet: Internet, root: FakeCa, issuer: FakeCa) {
    this.#server = server
    this.internet = internet
    this.root = root
    this.issuers = [issuer]
    this.directoryUrl = `https://localhost:${(server.address() as AddressInfo).port}/directory`
    server.on("request", (request, response) => {
      const chunks: Buffer[] = []
      const path = request.url!
      if (!/^hortus\/\d/.test(request.headers["user-agent"] ?? "")) this.violation(`${path} was requested by ${request.headers["user-agent"]}`)
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        this.requests.push(`${request.method} ${path}`)
        const asked = Buffer.concat(chunks).toString()
        this.bodies.push(asked)
        const answer = this.#answer(request.method!, path, asked)
        if (answer === "drop") return request.socket.destroy()
        if (answer === "hang") {
          this.hanging++
          return response.once("close", () => this.hanging--)
        }
        const { status, headers = {}, body = "" } = answer
        const isText = typeof body === "string"
        const type = isText ? "application/pem-certificate-chain" : status >= 400 ? "application/problem+json" : "application/json; charset=utf-8"
        response.writeHead(status, { "replay-nonce": this.#newNonce(), "content-type": type, ...headers })
        response.end(isText ? body : JSON.stringify(body))
      })
    })
  }

  violation(rule: string): void {
    this.violations.push(rule)
  }

  ordered(name: string): FakeOrder[] {
    return this.orders.filter((order) => order.name === name)
  }

  #url(path: string): string {
    return new URL(path, this.directoryUrl).href
  }

  #newNonce(): string {
    const nonce = randomBytes(16).toString("base64url")
    this.#nonces.add(nonce)
    return nonce
  }

  #answer(method: string, path: string, body: string): Reaction {
    const payload = method === "POST" ? this.#signed(path, body) : null
    if (payload && "problem" in payload) return payload.problem
    const scripted = this.onRequest(path, payload?.payload ?? null)
    if (scripted) return scripted
    const [, resource, id, action] = path.split("/")
    if (resource === "directory") return { status: 200, body: this.#directory() }
    if (resource === "nonce") return { status: 200 }
    if (resource === "account") return this.#account(payload!)
    if (resource === "new-order") return this.#newOrder(payload!)
    const order = this.orders[Number(id)]
    if (!order || order.account !== payload?.account) return problem(404, "malformed", "No such order")
    if (resource === "authorization") return { status: 200, body: this.#authorization(order) }
    if (resource === "challenge") return this.#challenge(order, action as ChallengeType)
    if (resource === "certificate") return this.#certificate(order, Number(action))
    if (action === "finalize") return this.#finalize(order, payload.payload!)
    return { status: 200, body: this.#order(order) }
  }

  #directory(): object {
    const meta = { termsOfService: "https://ca.test/terms", caaIdentities: ["ca.test"] }
    return { newNonce: this.#url("/nonce"), newAccount: this.#url("/account"), newOrder: this.#url("/new-order"), meta }
  }

  #signed(path: string, body: string): { payload: Payload | null; jwk: JsonWebKey; account: number } | { problem: FakeAnswer } {
    const jws = JSON.parse(body) as { protected: string; payload: string; signature: string }
    const header = JSON.parse(Buffer.from(jws.protected, "base64url").toString())
    if (!this.#nonces.delete(header.nonce)) return { problem: problem(400, "badNonce", "Unknown nonce") }
    if (header.url !== this.#url(path)) this.violation(`a request to ${path} was signed for ${header.url}`)
    if (header.alg !== "ES384") this.violation(`the account key uses ${header.alg}`)
    const account = this.accounts.findIndex((_, i) => header.kid === this.#url(`/account/${i}`))
    if (path !== "/account" && account < 0) return { problem: problem(400, "accountDoesNotExist", "No such account") }
    const jwk = path === "/account" ? header.jwk : this.accounts[account]
    const key = { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" as const }
    if (!verify("sha384", Buffer.from(`${jws.protected}.${jws.payload}`), key, Buffer.from(jws.signature, "base64url"))) {
      this.violation(`a request to ${path} has a wrong signature`)
    }
    return { payload: jws.payload ? JSON.parse(Buffer.from(jws.payload, "base64url").toString()) : null, jwk, account }
  }

  #account({ payload, jwk, account }: { payload: Payload | null; jwk: JsonWebKey; account: number }): FakeAnswer {
    if (payload?.termsOfServiceAgreed !== true) this.violation("an account was asked for without agreeing to the terms")
    if (account >= 0) return { status: 200, body: { status: "valid" } }
    const known = this.accounts.findIndex(({ x }) => x === jwk.x)
    const index = known < 0 ? this.accounts.push(jwk) - 1 : known
    return { status: known < 0 ? 201 : 200, headers: { location: this.#url(`/account/${index}`) }, body: { status: "valid" } }
  }

  #newOrder({ payload, account }: { payload: Payload | null; account: number }): FakeAnswer {
    const identifiers = payload?.identifiers as { type: string; value: string }[]
    if (identifiers.length !== 1 || identifiers[0]!.type !== "dns") this.violation(`an order for ${JSON.stringify(identifiers)}`)
    const name = identifiers[0]!.value
    const open = this.orders.find((order) => order.name === name && order.account === account && ["pending", "ready"].includes(order.status))
    const order: FakeOrder = open ?? {
      ...{ id: this.orders.length, name, account, token: randomBytes(16).toString("base64url") },
      ...{ status: "pending", authorization: "pending", challenge: null, error: null, certificateKey: null, chains: [] },
    }
    this.orders.push(order)
    this.asked.push({ name, at: Date.now() })
    return { status: 201, headers: { location: this.#url(`/order/${order.id}`) }, body: this.#order(order) }
  }

  #order({ id, name, status }: FakeOrder): object {
    return {
      status,
      identifiers: [{ type: "dns", value: name }],
      authorizations: [this.#url(`/authorization/${id}`)],
      finalize: this.#url(`/order/${id}/finalize`),
      ...(status === "valid" && { certificate: this.#url(`/certificate/${id}/0`) }),
    }
  }

  #authorization({ id, name, authorization, challenge, error, token }: FakeOrder): object {
    const challenges = this.offers
      .filter((type) => type === "dns-01" || !name.startsWith("*."))
      .map((type) => ({
        ...{ type, token, url: this.#url(`/challenge/${id}/${type}`), status: type === challenge ? authorization : "pending" },
        ...(type === challenge && error && { error: { type: `${ERROR}${this.refusalType}`, detail: error } }),
      }))
    return {
      status: authorization,
      identifier: { type: "dns", value: name.replace(/^\*\./, "") },
      ...(name.startsWith("*.") && { wildcard: true }),
      challenges,
    }
  }

  #challenge(order: FakeOrder, type: ChallengeType): FakeAnswer {
    if (order.challenge) this.violation(`${order.name} was to be checked twice in one order`)
    order.challenge = type
    this.busy++
    void this.#validate(order)
      .catch((error: Error) => error.message)
      .then((error) => {
        this.busy--
        order.error = error ?? null
        order.authorization = error ? "invalid" : "valid"
        order.status = error ? "invalid" : "ready"
      })
    return { status: 200, body: { type, url: this.#url(`/challenge/${order.id}/${type}`), status: "processing", token: order.token } }
  }

  async #validate(order: FakeOrder): Promise<string | undefined> {
    await this.onValidation(order)
    if (this.refuses) return this.refuses
    const { crv, kty, x, y } = this.accounts[order.account]!
    const answer = `${order.token}.${sha256(JSON.stringify({ crv, kty, x, y })).toString("base64url")}`
    if (order.challenge === "dns-01") {
      const found = this.internet.txt(`_acme-challenge.${order.name.replace(/^\*\./, "")}`)
      return found.includes(sha256(answer).toString("base64url")) ? undefined : `No TXT record found for ${order.name}`
    }
    const stream = this.internet.open({ purpose: "ACME_TLS", name: order.name })
    const socket = connect({ socket: stream, servername: order.name, ALPNProtocols: ["acme-tls/1"], rejectUnauthorized: false })
    await once(socket, "secureConnect").catch((error: NodeJS.ErrnoException) => Promise.reject(new Error(`The TLS handshake failed (${error.code})`)))
    const certificate = new X509Certificate(socket.getPeerX509Certificate()!.raw)
    socket.end()
    await once(socket, "close")
    const expected = Buffer.concat([Buffer.from([0x04, 0x20]), sha256(answer)])
    const extension = certificate.getExtension(ACME_IDENTIFIER)
    const names = certificate.getExtension(SubjectAlternativeNameExtension)!.names.items.map(({ value }) => value)
    if (socket.alpnProtocol !== "acme-tls/1" || !extension?.critical || !expected.equals(Buffer.from(extension.value)) || names.join() !== order.name) {
      return "The validation certificate is wrong"
    }
  }

  #finalize(order: FakeOrder, { csr }: Payload): FakeAnswer {
    if (order.status !== "ready") return problem(403, "orderNotReady", `The order is ${order.status}`)
    const request = new Pkcs10CertificateRequest(Buffer.from(csr, "base64url"))
    const names = new SubjectAlternativeNameExtension(request.getExtension(ALTERNATIVE_NAMES)!.rawData).names.items.map(({ value }) => value)
    if (names.join() !== order.name) this.violation(`the certificate request for ${order.name} names ${names.join()}`)
    const { crv, x } = createPublicKey({ key: Buffer.from(request.publicKey.rawData), format: "der", type: "spki" }).export({ format: "jwk" })
    if (crv !== "P-384") this.violation(`the certificate key is on ${crv}`)
    if (this.accounts.some((account) => account.x === x)) this.violation("the account key was used for a certificate")
    order.certificateKey = x!
    order.status = "processing"
    this.busy++
    void (async () => {
      if (!(await request.verify())) this.violation("the certificate request isn't signed with its key")
      const start = Date.now() - HOUR_MS
      const validity = { notBefore: new Date(start), notAfter: new Date(start + this.validityMs) }
      order.chains = await Promise.all(this.issuers.map((issuer) => issuer.certify(order.name, request.publicKey, validity)))
      order.status = "valid"
      this.busy--
    })()
    return { status: 200, body: this.#order(order) }
  }

  #certificate({ id, chains }: FakeOrder, index: number): FakeAnswer {
    const others = chains.flatMap((_, i) => (i === index ? [] : [`<${this.#url(`/certificate/${id}/${i}`)}>;rel="alternate"`]))
    return { status: 200, headers: { link: [`<${this.directoryUrl}>;rel="index"`, ...others].join(", ") }, body: chains[index] }
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections()
    await new Promise((resolve) => this.#server.close(resolve))
    if (this.violations.length > 0) throw new Error(`The daemon broke a rule of the certificate authority:\n${this.violations.join("\n")}`)
  }
}

export async function startFakeAcme(internet: Internet): Promise<FakeAcme> {
  const root = await createFakeCa("Fake Root")
  const { key, cert } = await root.issue("localhost")
  const server = createServer({ key, cert })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return new FakeAcme(server, internet, root, await createFakeCa("Fake Intermediate", "P-384", root))
}
