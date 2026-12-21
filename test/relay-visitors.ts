import { createPrivateKey } from "node:crypto"
import { Agent, request, type IncomingHttpHeaders } from "node:http"
import { connect as connectTls, type ConnectionOptions, type TLSSocket } from "node:tls"
import { hash } from "@node-rs/argon2"
import { WebSocket, type ClientOptions } from "ws"

import type { Ctx } from "../src/daemon/context.ts"
import { seal } from "../src/daemon/crypto.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { createEdge } from "../src/daemon/relay/edge.ts"
import type { Purpose } from "../src/daemon/relay/frames.ts"
import { createPassthrough } from "../src/daemon/relay/passthrough.ts"
import { startSsh } from "../src/daemon/ssh/server.ts"
import { createWebProxy } from "../src/daemon/web/proxy.ts"
import { createFakeCa, type Issued } from "./fake-ca.ts"
import type { FakeStream } from "./fake-relay.ts"
import { world } from "./helpers.ts"
import { APPS, CONSOLE, relayWorld } from "./relay-helpers.ts"
import { cleanup } from "./vm-helpers.ts"

export const VISITOR = "203.0.113.7"
export const SSH = { ALPNProtocols: ["hortus-ssh/1"] }

const ca = createFakeCa("Fake ACME CA")
const issued = Promise.all([CONSOLE, `*.${APPS}`].map(async (name) => ({ name, certificate: await (await ca).issue(name) })))

export function storeCertificate(ctx: Ctx, name: string, { key, cert }: Issued): void {
  const der = createPrivateKey(key).export({ format: "der", type: "pkcs8" })
  ctx.db.run(
    `INSERT OR REPLACE INTO relay_certificates (name, directory_url, encrypted_private_key, chain, not_before, not_after)
     VALUES (?, ?, ?, ?, '2025-01-01T00:00:00Z', '2099-01-01T00:00:00Z')`,
    name,
    ctx.config.relay.acme.directory_url,
    seal(ctx.key, der),
    cert,
  )
}

export const issue = async (name: string) => (await ca).issue(name)

export type Visitor = { purpose: Purpose; name: string; address?: string; tls?: ConnectionOptions }
export type Visited = { stream: FakeStream; socket: TLSSocket; agent: Agent; outcome: Promise<string> }
export type Reply = { status: number; headers: IncomingHttpHeaders; body: string }

export async function visitorWorld(configure: (ctx: Ctx) => void = () => {}) {
  const { ctx, relay, connect } = await relayWorld()
  configure(ctx)
  const people = world(ctx)
  ctx.config.workspaces.min_free_disk_mb = 0
  for (const { name, certificate } of await issued) storeCertificate(ctx, name, certificate)
  const ssh = (await startSsh(ctx, "127.0.0.1:0"))!
  cleanup(() => ssh.close())
  const app = createApp(ctx)
  const proxy = createWebProxy(ctx)
  const passThrough = createPassthrough(ctx, app.fetch, proxy, ssh)
  const edge = createEdge(ctx, proxy)
  const { peer, connection } = await connect({
    onStream: (stream, from) => (stream.prelude.purpose === "WEB_PUBLIC_HTTP" ? edge(stream, from) : passThrough(stream)),
  })
  const trusted = (await ca).cert

  function visit({ purpose, name, address, tls }: Visitor): Visited {
    const stream = peer.open({ purpose, name, address })
    const socket = connectTls({ socket: stream, servername: name, ca: trusted, ...tls })
    socket.allowHalfOpen = false
    const outcome = new Promise<string>((resolve) => {
      socket.once("secureConnect", () => resolve("secure"))
      socket.on("error", (error: NodeJS.ErrnoException) => resolve(/SSL alert number \d+/.exec(error.message)?.[0] ?? error.code ?? error.message))
      socket.once("close", () => resolve("closed"))
    })
    const agent = Object.assign(new Agent({ keepAlive: true, maxSockets: 1 }), { createConnection: () => socket })
    return { stream, socket, agent, outcome }
  }
  return { ...people, ctx, relay, peer, connection, ssh, app, proxy, visit, trusted }
}

type Ask = { host?: string; path?: string; method?: string; headers?: Record<string, string>; body?: string }

export function ask({ agent, stream }: Visited, { host = stream.prelude.name, path = "/", method = "GET", headers = {}, body }: Ask = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const asked = request({ agent, path, method, headers: { host, ...headers } }, (response) => {
      let text = ""
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => (text += chunk))
      response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body: text }))
    })
    asked.on("error", reject)
    asked.end(body)
  })
}

const PASSWORD = "correct horse battery"

export async function givePassword(ctx: Ctx, user: UserRow): Promise<void> {
  ctx.db.run("UPDATE users SET password_hash = ? WHERE id = ?", await hash(PASSWORD), user.id)
}

export function post(visitor: Visited, path: string, body: object, headers: Record<string, string> = {}): Promise<Reply> {
  const own = { origin: `https://${CONSOLE}`, "x-hortus": "1", "content-type": "application/json" }
  return ask(visitor, { method: "POST", path, headers: { ...own, ...headers }, body: JSON.stringify(body) })
}

export const signIn = (visitor: Visited, username: string, password = PASSWORD, headers: Record<string, string> = {}) =>
  post(visitor, "/api/auth/login", { username, password }, headers)

export const cookieOf = (reply: Reply) => reply.headers["set-cookie"]![0]!.split(";")[0]!

export function untilClosed(socket: TLSSocket): Promise<string> {
  return new Promise((resolve) => {
    let text = ""
    socket.setEncoding("latin1")
    socket.on("data", (chunk: string) => (text += chunk))
    socket.once("close", () => resolve(text))
  })
}

export function upgrade({ socket }: Visited, path: string, { protocols = [], ...options }: ClientOptions & { protocols?: string[] } = {}) {
  const webSocket = new WebSocket(`ws://visitor${path}`, protocols, { createConnection: () => socket, ...options })
  const opened = new Promise<number>((resolve) => {
    webSocket.once("open", () => resolve(101))
    webSocket.once("unexpected-response", (_request, response) => resolve(response.statusCode!))
    webSocket.on("error", () => resolve(0))
  })
  return { webSocket, opened }
}
