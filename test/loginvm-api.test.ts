import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test, vi } from "vitest"
import { WebSocket } from "ws"

import { TICKET_TTL_MS } from "../src/daemon/core/loginvm.ts"
import { createCredential } from "../src/daemon/core/resources.ts"
import { setUserDisabled } from "../src/daemon/core/users.ts"
import { updateWorkspace } from "../src/daemon/core/workspaces.ts"
import { openJson } from "../src/daemon/crypto.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { ApiError } from "../src/daemon/errors.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { serveVnc } from "../src/daemon/http/vnc.ts"
import { check } from "../src/daemon/net/firewall.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client, ORIGIN, status } from "./client.ts"
import { world } from "./helpers.ts"
import { BANNER, fakeLoginVms } from "./login-helpers.ts"
import { cleanup } from "./vm-helpers.ts"

const STATE = {
  cookies: [
    { name: "sid", value: "cookie-value-1234567890", domain: ".example.com", path: "/", httpOnly: true },
    { name: "pref", value: "dark", domain: "app.example.com", path: "/" },
    { name: "spoof", value: "substring-spoof", domain: "notexample.com", path: "/" },
    { name: "tail", value: "suffix-spoof", domain: "example.com.evil.test", path: "/" },
    { name: "other", value: "unrelated", domain: ".other.test", path: "/" },
  ],
  origins: [
    { origin: "https://app.example.com", localStorage: [{ name: "token", value: "local-value-1234567890" }], indexedDB: [] },
    { origin: "https://notexample.com", localStorage: [{ name: "x", value: "spoofed" }] },
    { origin: "https://example.com.evil.test", localStorage: [{ name: "y", value: "spoofed" }] },
  ],
}

async function setup(storageState: () => unknown = () => STATE) {
  const w = world()
  const { ctx, alice } = w
  const booted = fakeLoginVms(ctx, storageState)
  const server = createAdaptorServer({ fetch: createApp(ctx).fetch }) as Server
  serveVnc(ctx, server)
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  cleanup(() => {
    server.closeAllConnections()
    server.close()
  })
  const port = (server.address() as AddressInfo).port
  const api = client(ctx, alice)
  const startAs = (user: UserRow, target: object = {}) =>
    client(ctx, user).json<{ id: string; expiresAt: string }>("POST", "/api/login-vms", { targetScope: `user:${user.id}`, ...target })
  const start = (target: object = {}) => startAs(alice, target)
  return { ...w, booted, port, api, start, startAs }
}

type Offer = { ticket?: string; cookie?: string; origin?: string; protocols?: string[] }

function open(port: number, id: string, offer: Offer) {
  const protocols = offer.protocols ?? ["hortus.vnc", ...(offer.ticket ? [offer.ticket] : [])]
  const headers = { host: "localhost:7443", origin: offer.origin ?? ORIGIN, ...(offer.cookie ? { cookie: `hortus=${offer.cookie}` } : {}) }
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/login-vms/${id}/vnc`, protocols, { headers })
  const received: Buffer[] = []
  socket.on("message", (data: Buffer) => received.push(data))
  const opened = new Promise<number>((resolve) => {
    socket.on("open", () => resolve(101))
    socket.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0))
    socket.on("error", () => resolve(0))
  })
  const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()))
  cleanup(() => socket.terminate())
  return { socket, opened, closed, bytes: () => Buffer.concat(received), text: () => Buffer.concat(received).toString() }
}

async function until(check: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 5000; !check(); await sleep(5)) if (Date.now() > deadline) throw new Error("timed out")
}

const ticketFor = async (api: ReturnType<typeof client>, id: string) => (await api.json<{ ticket: string }>("POST", `/api/login-vms/${id}/ticket`)).ticket

async function viewer(s: Awaited<ReturnType<typeof setup>>, id: string) {
  const view = open(s.port, id, { ticket: await ticketFor(s.api, id), cookie: s.api.token() })
  expect(await view.opened).toBe(101)
  return view
}

test("starting a sign-in browser boots a Login VM on the right network and lists it for its starter only", async () => {
  const s = await setup()
  const { ctx, root, team, teamWs, booted } = s
  ctx.config.network.egress_allow_cidrs = [{ cidr: "10.9.0.0/16" }]
  updateWorkspace(ctx, root, teamWs, { egressAllowCidrs: [{ cidr: "10.20.0.0/16" }] })
  ctx.config.vm.max_login = 3

  const before = Date.now()
  const personal = await s.start({ startUrl: "https://example.com/login" })
  expect(Date.parse(personal.expiresAt) - before).toBeGreaterThanOrEqual(15 * 60_000)
  expect(Date.parse(personal.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000)
  expect([booted[0]!.spec.kind, booted[0]!.spec.share]).toEqual(["login", undefined])
  expect(booted[0]!.calls).toEqual([{ method: "login_start", params: { url: "https://example.com/login" } }])
  const reach = (index: number, ip: string) => check(booted[index]!.spec.egress!.policy(), ip, 443)
  expect([reach(0, "10.9.1.1"), reach(0, "10.20.1.1"), reach(0, "93.184.216.34")]).toEqual(["allowed", "not_public", "allowed"])

  const shared = await s.start({ targetScope: `group:${team}`, workspaceId: teamWs })
  expect([reach(1, "10.9.1.1"), reach(1, "10.20.1.1")]).toEqual(["allowed", "allowed"])

  const mine = (await s.api.json<Snapshot>("GET", "/api/snapshot")).loginVms
  expect(mine).toEqual([{ id: shared.id, targetScope: `group:${team}`, targetCredentialId: null, workspaceId: teamWs, expiresAt: shared.expiresAt }])
  expect(booted[0]!.destroyed).toBe(true)
  expect((await client(ctx, root).json<Snapshot>("GET", "/api/snapshot")).loginVms).toEqual([])
})

test("start refuses bad input, missing authority, a full host and a third browser", async () => {
  const s = await setup()
  const { ctx, bob, carol, booted } = s
  expect(await status(s.start({ startUrl: "file:///etc/passwd" }))).toBe(400)
  expect(await status(s.start({ startUrl: "javascript:alert(1)" }))).toBe(400)
  expect(await status(s.start({ targetScope: `user:${bob.id}` }))).toBe(403)
  expect(await status(s.start({ workspaceId: "missing" }))).toBe(404)
  ctx.config.workspaces.min_free_disk_mb = Number.MAX_SAFE_INTEGER
  await expect(s.start()).rejects.toMatchObject({ status: 507, body: { error: { code: "host_disk_low" } } })
  ctx.config.workspaces.min_free_disk_mb = 0
  expect(booted).toEqual([])
  await s.start()
  await s.startAs(bob)
  expect(await status(s.startAs(carol))).toBe(409)
  await s.start()
  expect(ctx.runtime.loginVms.size).toBe(2)
})

test("a VM that fails to boot, cannot start its browser or exits leaves nothing behind", async () => {
  const s = await setup()
  const { ctx, booted } = s
  const boot = ctx.bootVm
  ctx.bootVm = async () => Promise.reject(new ApiError(503, "image_missing", "The VM image is missing."))
  await expect(s.start()).rejects.toMatchObject({ status: 503, body: { error: { code: "image_missing" } } })
  expect(ctx.runtime.loginVms.size).toBe(0)

  ctx.bootVm = async (spec) => {
    const vm = await boot(spec)
    vm.exec.call = async () => Promise.reject(new Error("Xvfb did not start."))
    return vm
  }
  const error = vi.spyOn(console, "error").mockImplementation(() => {})
  await expect(s.start()).rejects.toMatchObject({
    status: 503,
    body: { error: { code: "vm_boot_failed", message: "The sign-in browser could not start. Try again." } },
  })
  expect(error).toHaveBeenCalledOnce()
  error.mockRestore()
  expect(ctx.runtime.loginVms.size).toBe(0)
  expect(booted.at(-1)!.destroyed).toBe(true)

  ctx.bootVm = boot
  const { id } = await s.start()
  booted.at(-1)!.exit()
  await until(() => !ctx.runtime.loginVms.has(id))
  expect(booted.at(-1)!.destroyed).toBe(true)
})

test("only the person who started a browser can reach it", async () => {
  const s = await setup()
  const { ctx, root, bob } = s
  const { id } = await s.start()
  for (const other of [root, bob]) {
    const api = client(ctx, other)
    expect(await status(api.json("POST", `/api/login-vms/${id}/ticket`))).toBe(404)
    expect(await status(api.json("POST", `/api/login-vms/${id}/preview`, { targetDomains: ["example.com"] }))).toBe(404)
    expect(await status(api.json("POST", `/api/login-vms/${id}/save`, { name: "stolen", targetDomains: ["example.com"] }))).toBe(404)
    expect(await status(api.json("DELETE", `/api/login-vms/${id}`))).toBe(404)
  }
  expect(await status(s.api.json("POST", "/api/login-vms/login_missing/ticket"))).toBe(404)
  expect(ctx.runtime.loginVms.has(id)).toBe(true)
  expect(s.booted[0]!.calls.map((call) => call.method)).toEqual(["login_start"])
})

test("the screen is proxied both ways over a WebSocket opened with a single-use ticket", async () => {
  const s = await setup()
  const { id } = await s.start()
  const ticket = await ticketFor(s.api, id)
  expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/)
  const view = open(s.port, id, { ticket, cookie: s.api.token() })
  expect(await view.opened).toBe(101)
  expect(view.socket.protocol).toBe("hortus.vnc")
  await until(() => view.text() === BANNER)
  view.socket.send(Buffer.from([0, 255, 1, 128]))
  const echoed = Buffer.concat([Buffer.from(`${BANNER}echo:`), Buffer.from([0, 255, 1, 128])])
  await until(() => view.bytes().length >= echoed.length)
  expect(view.bytes()).toEqual(echoed)
  view.socket.send("typed")
  await until(() => view.text().endsWith("echo:typed"))

  expect(await open(s.port, id, { ticket, cookie: s.api.token() }).opened).toBe(403)
  expect(view.socket.readyState).toBe(WebSocket.OPEN)
})

test("the WebSocket is refused before upgrading unless ticket, cookie, origin and protocol all match", async () => {
  const s = await setup()
  const { ctx, alice, bob } = s
  const { id } = await s.start()
  const cookie = s.api.token()
  const fresh = () => ticketFor(s.api, id)
  const attempt = async (offer: Offer) => open(s.port, id, offer).opened

  expect(await attempt({ cookie })).toBe(403)
  expect(await attempt({ cookie, ticket: "guess" })).toBe(403)
  expect(await attempt({ ticket: await fresh() })).toBe(403)
  expect(await attempt({ ticket: await fresh(), cookie, origin: "https://evil.test" })).toBe(403)
  expect(await attempt({ ticket: await fresh(), cookie: client(ctx, bob).token() })).toBe(403)
  expect(await attempt({ ticket: await fresh(), cookie: client(ctx, alice).token() })).toBe(403)
  expect(await attempt({ cookie, protocols: [await fresh()] })).toBe(403)

  const wrongVm = await s.startAs(bob)
  expect(await open(s.port, wrongVm.id, { ticket: await fresh(), cookie }).opened).toBe(403)
  expect(await open(s.port, "login_missing", { ticket: await fresh(), cookie }).opened).toBe(403)

  const stale = await fresh()
  const superseded = await fresh()
  expect(await attempt({ ticket: stale, cookie })).toBe(403)
  expect(superseded).not.toBe(stale)

  vi.useFakeTimers({ toFake: ["Date"] })
  try {
    const expiring = await fresh()
    vi.advanceTimersByTime(TICKET_TTL_MS + 1)
    expect(await attempt({ ticket: expiring, cookie })).toBe(403)
    const valid = await fresh()
    vi.advanceTimersByTime(TICKET_TTL_MS - 1000)
    expect(await attempt({ ticket: valid, cookie })).toBe(101)
  } finally {
    vi.useRealTimers()
  }
  expect(s.booted[0]!.calls.filter((call) => call.method === "vnc_connect")).toHaveLength(1)
})

test("a new viewer replaces the old one and gets a clean handshake", async () => {
  const s = await setup()
  const { id } = await s.start()
  const first = await viewer(s, id)
  await until(() => first.text() === BANNER)
  first.socket.send("from the first viewer")
  await until(() => first.text().includes("echo:from the first viewer"))

  const second = await viewer(s, id)
  await first.closed
  await until(() => second.text().length >= BANNER.length)
  second.socket.send("second")
  await until(() => second.text().includes("echo:second"))
  expect(second.text()).toBe(`${BANNER}echo:second`)
  expect(s.booted[0]!.screens).toBe(2)
  expect(s.ctx.runtime.streams.size).toBe(1)
})

test("preview counts cookies and origins per target domain by suffix and never returns values", async () => {
  const s = await setup()
  const { id } = await s.start()
  const preview = await s.api.json("POST", `/api/login-vms/${id}/preview`, { targetDomains: ["Example.com", ".app.example.com", "evil.test", "ample.com"] })
  expect(preview).toEqual({
    domains: [
      { domain: "example.com", cookies: 2, origins: 1 },
      { domain: "app.example.com", cookies: 1, origins: 1 },
      { domain: "evil.test", cookies: 1, origins: 1 },
      { domain: "ample.com", cookies: 0, origins: 0 },
    ],
    captured: [
      { domain: "app.example.com", cookies: 1, origins: 1 },
      { domain: "example.com", cookies: 1, origins: 0 },
      { domain: "example.com.evil.test", cookies: 1, origins: 1 },
      { domain: "notexample.com", cookies: 1, origins: 1 },
      { domain: "other.test", cookies: 1, origins: 0 },
    ],
  })
  expect(JSON.stringify(preview)).not.toMatch(/value|spoof|dark|unrelated/)
  expect(await status(s.api.json("POST", `/api/login-vms/${id}/preview`, { targetDomains: ["not a domain"] }))).toBe(400)
  expect(s.ctx.runtime.loginVms.has(id)).toBe(true)
})

test("save stores only the target domains' cookies and origins, encrypted, and closes the browser", async () => {
  const s = await setup()
  const { ctx, alice, booted } = s
  const { id } = await s.start()
  const view = await viewer(s, id)
  expect(await status(s.api.json("POST", `/api/login-vms/${id}/save`, { name: "example-login", targetDomains: ["nothing.test"] }))).toBe(400)
  expect(await status(s.api.json("POST", `/api/login-vms/${id}/save`, { targetDomains: ["example.com"] }))).toBe(400)
  expect(ctx.runtime.loginVms.has(id)).toBe(true)

  const { credentialId } = await s.api.json<{ credentialId: string }>("POST", `/api/login-vms/${id}/save`, {
    name: "example-login",
    description: "Example",
    targetDomains: ["example.com"],
    confidentiality: "PRIVATE",
    acl: [],
  })
  const row = ctx.db.get<{ scope: string; kind: string; name: string; target_domains: string; encrypted_blob: Buffer }>(
    "SELECT * FROM credentials WHERE id = ?",
    credentialId,
  )!
  expect(row).toMatchObject({ scope: `user:${alice.id}`, kind: "storage_state", name: "example-login", target_domains: '["example.com"]' })
  expect(row.encrypted_blob.includes("cookie-value-1234567890")).toBe(false)
  expect(openJson(ctx.key, row.encrypted_blob)).toEqual({
    cookies: [STATE.cookies[0], STATE.cookies[1]],
    origins: [{ origin: "https://app.example.com", localStorage: [{ name: "token", value: "local-value-1234567890" }] }],
  })
  expect(booted[0]!.destroyed).toBe(true)
  expect(ctx.runtime.loginVms.size).toBe(0)
  await view.closed
  expect(await status(s.api.json("POST", `/api/login-vms/${id}/save`, { name: "again", targetDomains: ["example.com"] }))).toBe(404)
})

test("an in-place refresh replaces the credential's contents and bumps its updated stamp", async () => {
  const s = await setup()
  const { ctx, alice } = s
  const credentialId = createCredential(ctx, alice, {
    scope: `user:${alice.id}`,
    kind: "storage_state",
    name: "existing",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: ["old.test"],
    storageState: { cookies: [], origins: [] },
  })
  const before = ctx.db.get<{ updated: string }>("SELECT updated FROM credentials WHERE id = ?", credentialId)!.updated
  await sleep(5)
  const { id } = await s.start({ targetCredentialId: credentialId })
  expect(await s.api.json("POST", `/api/login-vms/${id}/save`, { targetDomains: ["app.example.com"] })).toEqual({ credentialId })
  const row = ctx.db.get<{ name: string; updated: string; target_domains: string; encrypted_blob: Buffer }>(
    "SELECT * FROM credentials WHERE id = ?",
    credentialId,
  )!
  expect(row).toMatchObject({ name: "existing", target_domains: '["app.example.com"]' })
  expect(row.updated > before).toBe(true)
  expect(openJson<typeof STATE>(ctx.key, row.encrypted_blob).cookies.map((cookie) => cookie.name)).toEqual(["pref"])
})

test("save fails closed on a permission problem and reports a guest that does not answer", async () => {
  let answer: () => unknown = () => STATE
  const s = await setup(() => answer())
  const { ctx, team } = s
  const { id } = await s.start({ targetScope: `group:${team}` })
  await expect(
    s.api.json("POST", `/api/login-vms/${id}/save`, { name: "public-login", targetDomains: ["example.com"], confidentiality: "PUBLIC" }),
  ).rejects.toMatchObject({ status: 403 })
  expect(ctx.runtime.loginVms.size).toBe(0)
  expect(ctx.db.all("SELECT * FROM credentials")).toEqual([])

  const second = await s.start()
  answer = () => ({ cookies: "not a list" })
  await expect(s.api.json("POST", `/api/login-vms/${second.id}/preview`, { targetDomains: ["example.com"] })).rejects.toMatchObject({
    status: 502,
    body: { error: { code: "login_vm_unavailable" } },
  })
  answer = () => ({ cookies: [{ name: "big", value: "x".repeat(5 * 1024 * 1024), domain: "example.com", path: "/" }], origins: [] })
  expect(await status(s.api.json("POST", `/api/login-vms/${second.id}/save`, { name: "big", targetDomains: ["example.com"] }))).toBe(400)
  expect(ctx.runtime.loginVms.has(second.id)).toBe(true)
})

test("closing, revocation and signing out all end the viewer; a closed browser's tickets are dead", async () => {
  const s = await setup()
  const { ctx, root, alice, booted } = s
  ctx.config.vm.max_login = 4

  const closedByUser = await s.start()
  const first = await viewer(s, closedByUser.id)
  const leftover = await ticketFor(s.api, closedByUser.id)
  expect(await s.api.json("DELETE", `/api/login-vms/${closedByUser.id}`)).toEqual({ ok: true })
  await first.closed
  expect(booted[0]!.destroyed).toBe(true)
  expect(await open(s.port, closedByUser.id, { ticket: leftover, cookie: s.api.token() }).opened).toBe(403)
  expect((await s.api.json<Snapshot>("GET", "/api/snapshot")).loginVms).toEqual([])

  const signedOut = await s.start()
  const other = client(ctx, alice)
  const second = open(s.port, signedOut.id, { ticket: await ticketFor(other, signedOut.id), cookie: other.token() })
  expect(await second.opened).toBe(101)
  await other.json("POST", "/api/auth/logout")
  await second.closed
  expect(ctx.runtime.loginVms.has(signedOut.id)).toBe(true)
  expect(ctx.runtime.streams.size).toBe(0)

  const third = await viewer(s, signedOut.id)
  const pending = await ticketFor(s.api, signedOut.id)
  const cookie = s.api.token()
  setUserDisabled(ctx, root, alice.id, true)
  await third.closed
  expect(ctx.runtime.loginVms.size).toBe(0)
  expect(booted.every((vm) => vm.destroyed)).toBe(true)
  setUserDisabled(ctx, root, alice.id, false)
  expect(await open(s.port, signedOut.id, { ticket: pending, cookie }).opened).toBe(403)
})

test("the Console's content security policy allows the WebSocket on its own origin only", async () => {
  const s = await setup()
  const policy = (await s.api("GET", "/api/snapshot")).headers.get("content-security-policy")
  expect(policy).toContain("connect-src 'self' ws://localhost:7443;")
})
