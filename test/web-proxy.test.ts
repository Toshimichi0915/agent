import { request, type Server } from "node:http"
import { createRequire } from "node:module"
import type { AddressInfo } from "node:net"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test } from "vitest"
import { WebSocket } from "ws"

import { createConsoleSession } from "../src/daemon/core/auth.ts"
import { sha256hex } from "../src/daemon/crypto.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import { stopWebVm, webVmOf } from "../src/daemon/web/sandbox.ts"
import { addSite } from "../src/daemon/web/sites.ts"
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

async function signIn(ctx: ReturnType<typeof world>["ctx"], port: number, userId: string, siteId: string): Promise<string> {
  const token = createConsoleSession(ctx, userId, { address: "127.0.0.1", device: "test" })
  const start = await send(port, { host: "hortus.test:8080", path: `/auth/web?site=${siteId}`, headers: { cookie: `hortus=${token}` } })
  const callback = new URL(start.headers.location!)
  const signedIn = await send(port, { host: SITE, path: callback.pathname + callback.search })
  return signedIn.headers["set-cookie"]![0]!.split(";")[0]!
}

function removeFromGroup(ctx: ReturnType<typeof world>["ctx"], userId: string): void {
  ctx.db.tx(() => ctx.db.run("DELETE FROM group_members WHERE user_id = ?", userId))
}
