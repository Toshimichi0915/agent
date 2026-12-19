import { hkdfSync } from "node:crypto"
import { request, type Server } from "node:http"
import { createRequire } from "node:module"
import type { AddressInfo } from "node:net"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test } from "vitest"
import { WebSocket } from "ws"

import type { Ctx } from "../src/daemon/context.ts"
import { createConsoleSession } from "../src/daemon/core/auth.ts"
import { seal, sha256hex } from "../src/daemon/crypto.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import { stopWebVm, webVmOf } from "../src/daemon/web/sandbox.ts"
import { addSite, getSite, updateSite } from "../src/daemon/web/sites.ts"
import { world } from "./helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { fakeWebVms, freePort, hostedSite, send, siteInput, until, webContext } from "./web-helpers.ts"

async function listening(ctx: ReturnType<typeof world>["ctx"]): Promise<number> {
  const server = createAdaptorServer({ fetch: createApp(ctx).fetch }) as Server
  routeByHost(ctx, server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => server.close())
  return (server.address() as AddressInfo).port
}

async function setup(overrides: Parameters<typeof siteInput>[1] = {}) {
  const w = world()
  webContext(w.ctx)
  fakeWebVms(w.ctx)
  const appPort = await freePort()
  const siteId = await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(appPort, overrides))
  const port = await listening(w.ctx)
  return { ...w, siteId, appPort, port }
}

const SITE = "demo.apps.test:8080"

test("a public app answers through its address with a canonical Host and forwarding headers", async () => {
  const { port } = await setup()
  const reply = await send(port, {
    host: SITE,
    path: "/hello?x=1",
    headers: { "x-forwarded-for": "6.6.6.6", forwarded: "for=6.6.6.6", cookie: "hortus=console-token; a=b; hortus-web=x" },
  })
  expect(reply.status).toBe(200)
  const seen = JSON.parse(reply.body) as { url: string; headers: Record<string, string>; env: { PORT: string } }
  expect(seen.url).toBe("/hello?x=1")
  expect(seen.headers.host).toBe(SITE)
  expect(seen.headers["x-forwarded-for"]).toBe("127.0.0.1")
  expect(seen.headers["x-forwarded-proto"]).toBe("http")
  expect(seen.headers["x-forwarded-host"]).toBe(SITE)
  expect(seen.headers["x-forwarded-port"]).toBe("8080")
  expect(seen.headers.forwarded).toBeUndefined()
  expect(seen.headers.cookie).toBe("a=b")
  expect(reply.headers["set-cookie"]).toEqual(["app=1; Path=/"])
})

test("no spelling of a forwarding header reaches the app, nor what a visitor keeps to its own connection", async () => {
  const { port } = await setup()
  const forged = { "X_Forwarded-For": "6.6.6.6", "x-forwarded-user": "admin", X_FORWARDED_PROTO: "https", X_Real_IP: "6.6.6.6", Proxy_Connection: "close" }
  const own = { connection: "close, X-Hop", x_hop: "1", expect: "100-continue" }
  const { headers } = JSON.parse((await send(port, { host: SITE, headers: { ...forged, ...own, X_Custom: "kept" } })).body) as { headers: object }
  expect(headers).toEqual({
    host: SITE,
    connection: "close",
    x_custom: "kept",
    "x-forwarded-for": "127.0.0.1",
    "x-forwarded-proto": "http",
    "x-forwarded-host": SITE,
    "x-forwarded-port": "8080",
  })
})

test("what a trusted proxy in front says about a visitor reaches the app, but not in place of what hortus says itself", async () => {
  const { ctx, port } = await setup()
  const heard = async () => {
    const said = { "X-Forwarded-User": "alice", "X-Forwarded-Email": "alice@corp.test", "X-Forwarded-For": "6.6.6.6, 203.0.113.9" }
    const others = {
      X_Forwarded_User: "admin",
      X_Forwarded_For: "6.6.6.6",
      "X-Forwarded_Host": "evil.test",
      "X-Forwarded-Proto": "gopher",
      "X-Real-IP": "6.6.6.6",
    }
    const { body } = await send(port, { host: SITE, headers: { ...said, ...others, Forwarded: "for=6.6.6.6" } })
    return (JSON.parse(body) as { headers: object }).headers
  }
  const own = { host: SITE, connection: "close", "x-forwarded-proto": "http", "x-forwarded-host": SITE, "x-forwarded-port": "8080" }
  expect(await heard()).toEqual({ ...own, "x-forwarded-for": "127.0.0.1" })
  ctx.config.console.trust_proxy = true
  expect(await heard()).toEqual({ ...own, "x-forwarded-for": "203.0.113.9", "x-forwarded-user": "alice", "x-forwarded-email": "alice@corp.test" })
  ctx.config.console.listen = "0.0.0.0:7443"
  expect(await heard()).toEqual({ ...own, "x-forwarded-for": "127.0.0.1" })
})

test("a visitor who calls Content-Length a matter of the connection can't turn a body into a second request", async () => {
  const { port } = await setup()
  const body = `GET /smuggled HTTP/1.1\r\nHost: ${SITE}\r\n\r\n`
  const headers = { connection: "close, content-length", "content-length": String(body.length) }
  expect(JSON.parse((await send(port, { host: SITE, headers, body })).body)).toMatchObject({ url: "/", body })
})

test.each([
  ["gzip", 502],
  ["gzip, chunked", 502],
  ["chunked, identity", 502],
  ["identity", 200],
])("an answer with Transfer-Encoding %s gets %d, for a page and for a refused WebSocket", async (coding, status) => {
  const answer = JSON.stringify(`HTTP/1.1 200 OK\r\nTransfer-Encoding: ${coding}\r\n\r\nhello`)
  const command = `node -e 'require("net").createServer((s) => s.once("data", () => s.end(${answer}))).listen(Number(process.env.PORT), "127.0.0.1")'`
  const { port } = await setup({ command })
  const page = await send(port, { host: SITE })
  expect([page.status, page.body === "hello"]).toEqual([status, status === 200])
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { host: SITE } })
  const refused = await new Promise<number>((resolve) =>
    socket.on("unexpected-response", (request, response) => (request.destroy(), resolve(response.statusCode!))),
  )
  expect(refused).toBe(status)
})

test("requests for unknown hosts get 421 and the Console still answers on its own host", async () => {
  const { port } = await setup()
  expect((await send(port, { host: "evil.example:8080" })).status).toBe(421)
  expect((await send(port, { host: "nope.apps.test:8080" })).status).toBe(404)
  const console = await send(port, { host: "hortus.test:8080", path: "/api/auth/state" })
  expect(console.status).toBe(200)
})

test("a private app sends a signed-out browser to the Console and refuses other requests", async () => {
  const { port } = await setup({ visibility: "private" })
  const page = await send(port, { host: SITE, path: "/a?b=c", headers: { "sec-fetch-mode": "navigate" } })
  expect(page.status).toBe(302)
  const location = new URL(page.headers.location!)
  expect(location.origin).toBe("http://hortus.test:8080")
  expect(location.pathname).toBe("/auth/web")
  expect(location.searchParams.get("return_to")).toBe("/a?b=c")
  expect(page.headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'none'")
  expect((await send(port, { host: SITE, headers: { "sec-fetch-mode": "cors" } })).status).toBe(401)
  expect((await send(port, { host: SITE, method: "POST" })).status).toBe(401)
})

test("a member signs in to a private app through a one-time ticket from the Console", async () => {
  const { ctx, bob, siteId, port } = await setup({ visibility: "private" })
  const token = createConsoleSession(ctx, bob.id, { address: "127.0.0.1", device: "test" })
  const start = await send(port, { host: "hortus.test:8080", path: `/auth/web?site=${siteId}&return_to=%2Finside`, headers: { cookie: `hortus=${token}` } })
  expect(start.status).toBe(302)
  const callback = new URL(start.headers.location!)
  expect(callback.host).toBe(SITE)
  const signedIn = await send(port, { host: SITE, path: callback.pathname + callback.search })
  expect(signedIn.status).toBe(302)
  expect(signedIn.headers.location).toBe("/inside")
  const cookie = signedIn.headers["set-cookie"]![0]!.split(";")[0]!
  expect(cookie.startsWith("hortus-web=")).toBe(true)
  expect((await send(port, { host: SITE, path: callback.pathname + callback.search })).status).toBe(403)
  const inside = await send(port, { host: SITE, path: "/inside", headers: { cookie } })
  expect(inside.status).toBe(200)
  expect(JSON.parse(inside.body).headers.cookie).toBeUndefined()
  ctx.db.run("DELETE FROM console_sessions WHERE hash = ?", sha256hex(token))
  expect((await send(port, { host: SITE, path: "/inside", headers: { cookie, "sec-fetch-mode": "cors" } })).status).toBe(401)
})

const WS_MODULE = createRequire(import.meta.url).resolve("ws")
const wsEcho = `node -e 'const { WebSocketServer } = require(${JSON.stringify(WS_MODULE)}); const http = require("http"); const server = http.createServer((q, s) => { if (q.url === "/events") { s.writeHead(200, { "content-type": "text/event-stream" }); s.write("data: one\\n\\n"); setTimeout(() => s.write("data: two\\n\\n"), 300) } else s.end("plain") }); new WebSocketServer({ server }).on("connection", (ws, q) => ws.on("message", (m) => ws.send("echo " + m + " " + q.headers.host))); server.listen(Number(process.env.PORT), "127.0.0.1")'`

function openSocket(port: number, headers: Record<string, string> = {}): Promise<{ socket: WebSocket; status: number | null }> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { host: SITE, ...headers } })
    cleanup(() => socket.terminate())
    socket.once("open", () => resolve({ socket, status: 101 }))
    socket.once("unexpected-response", (_req, res) => resolve({ socket, status: res.statusCode ?? null }))
    socket.once("error", () => resolve({ socket, status: null }))
  })
}

test("WebSockets pass through to the app byte for byte", async () => {
  const { port } = await setup({ command: wsEcho })
  const { socket, status } = await openSocket(port)
  expect(status).toBe(101)
  const reply = new Promise<string>((resolve) => socket.once("message", (data) => resolve(String(data))))
  socket.send("hi")
  expect(await reply).toBe(`echo hi ${SITE}`)
})

test("a private app accepts WebSockets only from its own origin and a signed-in member", async () => {
  const { ctx, bob, siteId, port } = await setup({ command: wsEcho, visibility: "private" })
  const cookie = await signIn(ctx, port, bob.id, siteId)
  expect((await openSocket(port)).status).toBe(401)
  expect((await openSocket(port, { cookie, origin: "http://evil.apps.test:8080" })).status).toBe(403)
  const { status, socket } = await openSocket(port, { cookie, origin: "http://demo.apps.test:8080" })
  expect(status).toBe(101)
  const closed = new Promise((resolve) => socket.once("close", resolve))
  removeFromGroup(ctx, bob.id)
  await closed
})

test("server-sent events stream through without waiting for the response to end", async () => {
  const { port } = await setup({ command: wsEcho })
  const first = await new Promise<string>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/events", headers: { host: SITE } }, (res) => {
      res.setEncoding("utf8")
      res.once("data", (chunk: string) => {
        resolve(chunk)
        req.destroy()
      })
    })
    req.on("error", reject)
    req.end()
  })
  expect(first).toBe("data: one\n\n")
})

test("a signed-in browser can't be used for cross-site writes to a private app", async () => {
  const { ctx, bob, siteId, port } = await setup({ visibility: "private" })
  const cookie = await signIn(ctx, port, bob.id, siteId)
  expect((await send(port, { host: SITE, method: "POST", headers: { cookie, origin: "http://evil.apps.test:8080" }, body: "x" })).status).toBe(403)
  expect((await send(port, { host: SITE, method: "POST", headers: { cookie, "sec-fetch-site": "same-site" }, body: "x" })).status).toBe(403)
  const same = await send(port, { host: SITE, method: "POST", headers: { cookie, origin: "http://demo.apps.test:8080" }, body: "x" })
  expect(same.status).toBe(200)
  expect(JSON.parse(same.body).body).toBe("x")
})

test("signing out of a private app clears its cookie", async () => {
  const { ctx, bob, siteId, port } = await setup({ visibility: "private" })
  const cookie = await signIn(ctx, port, bob.id, siteId)
  expect((await send(port, { host: SITE, path: "/__hortus_auth/logout", headers: { cookie } })).status).toBe(405)
  expect((await send(port, { host: SITE, path: "/__hortus_auth/other" })).status).toBe(404)
  const out = await send(port, { host: SITE, path: "/__hortus_auth/logout", method: "POST", headers: { cookie, origin: "http://demo.apps.test:8080" } })
  expect(out.status).toBe(200)
  expect(out.headers["set-cookie"]![0]).toContain("Max-Age=0")
})

const open = (ctx: Ctx, siteId: string, visibility: "public" | "private", port: number) => {
  const { name, subdomain, command, cwd } = getSite(ctx, siteId)!
  return updateSite(ctx, ctx.db.get<UserRow>("SELECT * FROM users WHERE username = 'alice'")!, siteId, {
    ...{ name, subdomain, command, cwd, port, visibility, credentialIds: [] },
    enabled: true,
  })
}

test("sign-ins end when a private app becomes public, tickets on their way included, and those of other apps stay", async () => {
  const { ctx, teamWs, alice, bob, siteId, appPort, port } = await setup({ visibility: "private" })
  const other = await hostedSite(ctx, teamWs, alice.id, siteInput(await freePort(), { name: "other", subdomain: "other", visibility: "private" }))
  const OTHER = "other.apps.test:8080"
  const cookie = await signIn(ctx, port, bob.id, siteId)
  const otherCookie = await signIn(ctx, port, bob.id, other, OTHER)
  const token = createConsoleSession(ctx, bob.id, { address: "127.0.0.1", device: "test" })
  const ticket = async () => {
    const start = await send(port, { host: "hortus.test:8080", path: `/auth/web?site=${siteId}&return_to=%2F`, headers: { cookie: `hortus=${token}` } })
    const { pathname, search } = new URL(start.headers.location!)
    return pathname + search
  }
  const inside = async (host: string, value: string) => (await send(port, { host, headers: { cookie: value, "sec-fetch-mode": "cors" } })).status
  expect([await inside(SITE, cookie), await inside(OTHER, otherCookie)]).toEqual([200, 200])
  const onItsWay = [await ticket(), await ticket()]

  await open(ctx, siteId, "public", appPort)
  expect((await send(port, { host: SITE, path: onItsWay[0] })).status).toBe(404)
  await open(ctx, siteId, "private", appPort)
  expect((await send(port, { host: SITE, path: onItsWay[1] })).status).toBe(403)
  expect([await inside(SITE, cookie), await inside(OTHER, otherCookie)]).toEqual([401, 200])

  const again = await signIn(ctx, port, bob.id, siteId)
  await open(ctx, siteId, "private", appPort)
  expect(await inside(SITE, again)).toBe(200)
})

test("a cookie from before apps counted their public periods still signs in, unless the app has been public since", async () => {
  const { ctx, bob, siteId, appPort, port } = await setup({ visibility: "private" })
  const session = sha256hex(createConsoleSession(ctx, bob.id, { address: "127.0.0.1", device: "test" }))
  const key = Buffer.from(hkdfSync("sha256", ctx.key, Buffer.alloc(0), "hortus web app sign-in cookie", 32))
  const cookie = `hortus-web=${seal(key, JSON.stringify({ session, site: siteId })).toString("base64url")}`
  const status = async () => (await send(port, { host: SITE, headers: { cookie, "sec-fetch-mode": "cors" } })).status
  expect(await status()).toBe(200)
  await open(ctx, siteId, "public", appPort)
  await open(ctx, siteId, "private", appPort)
  expect(await status()).toBe(401)
})

test("someone outside the workspace is refused on the Console, and return_to can't leave the app", async () => {
  const { ctx, carol, bob, siteId, port } = await setup({ visibility: "private" })
  const outsider = createConsoleSession(ctx, carol.id, { address: "127.0.0.1", device: "test" })
  expect((await send(port, { host: "hortus.test:8080", path: `/auth/web?site=${siteId}`, headers: { cookie: `hortus=${outsider}` } })).status).toBe(403)
  const member = createConsoleSession(ctx, bob.id, { address: "127.0.0.1", device: "test" })
  for (const target of ["//evil.example/x", "/\\evil", "https://evil.example/", "/ok\r\nx: y"]) {
    const start = await send(port, {
      host: "hortus.test:8080",
      path: `/auth/web?site=${siteId}&return_to=${encodeURIComponent(target)}`,
      headers: { cookie: `hortus=${member}` },
    })
    expect(new URL(start.headers.location!).searchParams.get("return_to")).toBe("/")
  }
  const anonymous = await send(port, { host: "hortus.test:8080", path: `/auth/web?site=${siteId}&return_to=%2Fdeep` })
  expect(anonymous.status).toBe(302)
  expect(new URLSearchParams(anonymous.headers.location!.split("?")[1]).get("next")).toBe(`/auth/web?site=${siteId}&return_to=%2Fdeep`)
})

test("bodies over the size limit are refused", async () => {
  const { ctx, port } = await setup()
  ctx.config.web.max_request_body_mb = 1
  const big = "x".repeat(1024 * 1024 + 1)
  expect((await send(port, { host: SITE, method: "POST", body: big })).status).toBe(413)
})

test("a public app limits how fast one address can send requests", async () => {
  const { ctx } = await setup()
  ctx.config.web.public_rate_limit_rpm = 5
  const port = await listening(ctx)
  const statuses: number[] = []
  for (let i = 0; i < 4; i++) statuses.push((await send(port, { host: SITE })).status)
  expect(statuses.slice(0, 1)).toEqual([200])
  expect(statuses).toContain(429)
})

test("an app that has not started listening answers 503 with a retry hint, and so does a stopped sandbox", async () => {
  const w = world()
  webContext(w.ctx)
  fakeWebVms(w.ctx)
  await addSite(
    w.ctx,
    w.ctx.db.get("SELECT * FROM workspaces WHERE id = ?", w.teamWs)!,
    w.alice.id,
    siteInput(await freePort(), { command: "sleep 600" }),
    true,
  )
  await until(() => webVmOf(w.ctx, w.teamWs)?.status === "running", "the sandbox")
  const port = await listening(w.ctx)
  const starting = await send(port, { host: SITE })
  expect(starting.status).toBe(503)
  expect(starting.headers["retry-after"]).toBe("2")
  await stopWebVm(w.ctx, w.teamWs, "stopped_manually")
  const stopped = await send(port, { host: SITE })
  expect(stopped.status).toBe(503)
  expect(stopped.body).toContain("not running")
})

async function signIn(ctx: ReturnType<typeof world>["ctx"], port: number, userId: string, siteId: string, host = SITE): Promise<string> {
  const token = createConsoleSession(ctx, userId, { address: "127.0.0.1", device: "test" })
  const start = await send(port, { host: "hortus.test:8080", path: `/auth/web?site=${siteId}`, headers: { cookie: `hortus=${token}` } })
  const callback = new URL(start.headers.location!)
  const signedIn = await send(port, { host, path: callback.pathname + callback.search })
  return signedIn.headers["set-cookie"]![0]!.split(";")[0]!
}

function removeFromGroup(ctx: ReturnType<typeof world>["ctx"], userId: string): void {
  ctx.db.tx(() => ctx.db.run("DELETE FROM group_members WHERE user_id = ?", userId))
}
