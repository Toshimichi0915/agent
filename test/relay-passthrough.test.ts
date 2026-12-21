import { duplexPair } from "node:stream"
import { connect } from "node:tls"
import { describe, expect, test } from "vitest"

import { serverContext } from "../src/daemon/relay/certificates.ts"
import type { Purpose } from "../src/daemon/relay/frames.ts"
import { shellViews } from "../src/daemon/ssh/shells.ts"
import { addWebSite } from "./helpers.ts"
import { BANNER, fakeLoginVms } from "./login-helpers.ts"
import { APPS, CONSOLE, until } from "./relay-helpers.ts"
import { ask, cookieOf, givePassword, issue, post, signIn, SSH, untilClosed, upgrade, VISITOR, visitorWorld, type Reply } from "./relay-visitors.ts"
import { addKey, fakeShellVms, run, sshConnect } from "./ssh-helpers.ts"
import { fakeWebVms, freePort, hostedSite, siteInput } from "./web-helpers.ts"

const BLOG = `blog.${APPS}`
const SHOP = `shop.${APPS}`
const ACME = { ALPNProtocols: ["acme-tls/1"] }

const ILLEGAL_PARAMETER = "SSL alert number 47"
const UNRECOGNIZED_NAME = "SSL alert number 112"
const NO_PROTOCOL = "SSL alert number 120"
const PROTOCOL_VERSION = "SSL alert number 70"
const HANDSHAKE_FAILURE = "SSL alert number 40"

async function withSites() {
  const w = await visitorWorld()
  addWebSite(w.ctx, w.teamWs, { subdomain: "blog" })
  addWebSite(w.ctx, w.teamWs, { subdomain: "shop" })
  addWebSite(w.ctx, w.teamWs, { subdomain: "off", enabled: false })
  return w
}

describe("who is let in", () => {
  test("each purpose reaches its own service over TLS 1.3, and the web ones over TLS 1.2 too", async () => {
    const w = await withSites()
    const pending = await issue("new.demo.hortus.app")
    w.ctx.runtime.acmeChallenges.set("new.demo.hortus.app", serverContext(pending.key, pending.cert))
    const reach = async (purpose: Purpose, name: string, tls = {}) => {
      const { socket, outcome } = w.visit({ purpose, name, tls })
      expect(await outcome).toBe("secure")
      return [socket.getProtocol(), socket.alpnProtocol]
    }
    for (const [purpose, name] of [
      ["CONSOLE_HTTP", CONSOLE],
      ["WEB_HTTP", BLOG],
    ] as const) {
      expect(await reach(purpose, name)).toEqual(["TLSv1.3", false])
      expect(await reach(purpose, name, { ALPNProtocols: ["h2", "http/1.1"] })).toEqual(["TLSv1.3", "http/1.1"])
      expect(await reach(purpose, name, { maxVersion: "TLSv1.2" })).toEqual(["TLSv1.2", false])
    }
    expect(await reach("CONSOLE_HTTP", CONSOLE, { servername: "Demo.Hortus.ME" })).toEqual(["TLSv1.3", false])
    expect(await reach("SSH_TLS", CONSOLE, SSH)).toEqual(["TLSv1.3", "hortus-ssh/1"])
    expect(await reach("ACME_TLS", "new.demo.hortus.app", ACME)).toEqual(["TLSv1.3", "acme-tls/1"])
    expect(await reach("ACME_TLS", "new.demo.hortus.app", { ...ACME, maxVersion: "TLSv1.2" })).toEqual(["TLSv1.2", "acme-tls/1"])
  })

  test.each([
    ["the Console's purpose with a site's name", "CONSOLE_HTTP", BLOG, {}, UNRECOGNIZED_NAME],
    ["the Console's purpose with a stranger's name", "CONSOLE_HTTP", "demo.example.org", {}, UNRECOGNIZED_NAME],
    ["the sites' purpose with the Console's name", "WEB_HTTP", CONSOLE, {}, UNRECOGNIZED_NAME],
    ["a site that doesn't exist", "WEB_HTTP", `nope.${APPS}`, {}, UNRECOGNIZED_NAME],
    ["a disabled site", "WEB_HTTP", `off.${APPS}`, {}, UNRECOGNIZED_NAME],
    ["the base domain itself", "WEB_HTTP", APPS, {}, UNRECOGNIZED_NAME],
    ["a name two levels under the base domain", "WEB_HTTP", `x.${BLOG}`, {}, UNRECOGNIZED_NAME],
    ["a site's subdomain under another domain", "WEB_HTTP", "blog.evil.app", {}, UNRECOGNIZED_NAME],
    ["a name that only ends like the base domain", "WEB_HTTP", `blog-${APPS}`, {}, UNRECOGNIZED_NAME],
    ["SSH with a site's name", "SSH_TLS", BLOG, SSH, UNRECOGNIZED_NAME],
    ["SSH with a site's name and another protocol", "SSH_TLS", BLOG, {}, UNRECOGNIZED_NAME],
    ["a challenge for a name that has none", "ACME_TLS", CONSOLE, ACME, NO_PROTOCOL],
    ["the Console over HTTP/2 only", "CONSOLE_HTTP", CONSOLE, { ALPNProtocols: ["h2"] }, NO_PROTOCOL],
    ["the Console's purpose with the SSH protocol", "CONSOLE_HTTP", CONSOLE, SSH, NO_PROTOCOL],
    ["the Console's purpose with the ACME protocol", "CONSOLE_HTTP", CONSOLE, ACME, NO_PROTOCOL],
    ["a site with the SSH protocol", "WEB_HTTP", BLOG, SSH, NO_PROTOCOL],
    ["SSH without a protocol", "SSH_TLS", CONSOLE, {}, NO_PROTOCOL],
    ["SSH with the web protocol", "SSH_TLS", CONSOLE, { ALPNProtocols: ["http/1.1"] }, NO_PROTOCOL],
    ["SSH among other protocols", "SSH_TLS", CONSOLE, { ALPNProtocols: ["hortus-ssh/1", "http/1.1"] }, NO_PROTOCOL],
    ["SSH over TLS 1.2", "SSH_TLS", CONSOLE, { ...SSH, maxVersion: "TLSv1.2" }, PROTOCOL_VERSION],
    ["the Console over TLS 1.1", "CONSOLE_HTTP", CONSOLE, { minVersion: "TLSv1", maxVersion: "TLSv1.1", ciphers: "DEFAULT@SECLEVEL=0" }, PROTOCOL_VERSION],
    ["the Console with CBC ciphers", "CONSOLE_HTTP", CONSOLE, { maxVersion: "TLSv1.2", ciphers: "ECDHE-ECDSA-AES256-SHA384" }, HANDSHAKE_FAILURE],
    ["the Console for a site's name in the TLS greeting", "CONSOLE_HTTP", CONSOLE, { servername: BLOG }, ILLEGAL_PARAMETER],
    ["a site for the Console's name in the TLS greeting", "WEB_HTTP", BLOG, { servername: CONSOLE }, ILLEGAL_PARAMETER],
    ["a site for another site's name in the TLS greeting", "WEB_HTTP", BLOG, { servername: SHOP }, ILLEGAL_PARAMETER],
    ["SSH for a site's name in the TLS greeting", "SSH_TLS", CONSOLE, { ...SSH, servername: BLOG }, ILLEGAL_PARAMETER],
    ["the Console without a name in the TLS greeting", "CONSOLE_HTTP", CONSOLE, { servername: "" }, ILLEGAL_PARAMETER],
  ] as const)("%s is refused with an alert that ends the stream", async (_, purpose, name, tls, alert) => {
    const w = await withSites()
    const { stream, outcome } = w.visit({ purpose, name, tls: tls as object })
    expect(await outcome).toBe(alert)
    await until(() => stream.ended)
    expect(stream.resetWith).toBeNull()
  })

  test("a TLS greeting that arrives in many small records and packets completes the handshake", async () => {
    const w = await visitorWorld()
    const stream = w.peer.open({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    const [near, far] = duplexPair()
    const socket = connect({ socket: near, servername: CONSOLE, rejectUnauthorized: false })
    const greeting = await new Promise<Buffer>((resolve) => far.once("data", resolve))
    for (let at = 5; at < greeting.length; at += 100) {
      const part = greeting.subarray(at, at + 100)
      for (const bytes of [greeting.subarray(0, 3), Buffer.from([0, part.length]), part]) stream.write(bytes)
      await new Promise((resolve) => setImmediate(resolve))
    }
    far.pipe(stream).pipe(far)
    await new Promise((resolve) => socket.once("secureConnect", resolve))
    socket.destroy()
  })

  test.each([
    ["plain HTTP", Buffer.from(`GET /api/auth/state HTTP/1.1\r\nHost: ${CONSOLE}\r\n\r\n`)],
    ["plain SSH", Buffer.from("SSH-2.0-OpenSSH_10.0\r\n")],
    ["a TLS alert", Buffer.from([21, 3, 3, 0, 2, 1, 0])],
  ])("%s instead of TLS gets an alert and nothing else", async (_, bytes) => {
    const w = await visitorWorld()
    for (const purpose of ["CONSOLE_HTTP", "SSH_TLS"] as const) {
      const stream = w.peer.open({ purpose, name: CONSOLE })
      stream.write(bytes)
      expect(Buffer.concat(await stream.toArray())).toEqual(Buffer.from([0x15, 3, 3, 0, 2, 2, 47]))
      expect(stream.ended).toBe(true)
    }
  })

  test("a pending challenge opens its name only to the ACME protocol alone, and only until it ends", async () => {
    const w = await withSites()
    const { key, cert } = await issue(BLOG)
    w.ctx.runtime.acmeChallenges.set(BLOG, serverContext(key, cert))
    const reach = (purpose: Purpose, tls: object) => w.visit({ purpose, name: BLOG, tls }).outcome
    expect(await reach("ACME_TLS", ACME)).toBe("secure")
    expect(await reach("ACME_TLS", {})).toBe(NO_PROTOCOL)
    expect(await reach("ACME_TLS", { ALPNProtocols: ["acme-tls/1", "http/1.1"] })).toBe(NO_PROTOCOL)
    expect(await reach("ACME_TLS", { ALPNProtocols: ["http/1.1"] })).toBe(NO_PROTOCOL)
    expect(await reach("WEB_HTTP", ACME)).toBe(NO_PROTOCOL)
    w.ctx.runtime.acmeChallenges.delete(BLOG)
    expect(await reach("ACME_TLS", ACME)).toBe(NO_PROTOCOL)
  })

  test("a challenge connection ends as soon as its handshake is complete", async () => {
    const w = await visitorWorld()
    const { key, cert } = await issue(BLOG)
    w.ctx.runtime.acmeChallenges.set(BLOG, serverContext(key, cert))
    const { stream, socket, outcome } = w.visit({ purpose: "ACME_TLS", name: BLOG, tls: ACME })
    socket.allowHalfOpen = true
    socket.write(`GET /api/auth/state HTTP/1.1\r\nHost: ${CONSOLE}\r\n\r\n`)
    let answer = ""
    socket.on("data", (chunk) => (answer += chunk))
    expect(await outcome).toBe("secure")
    await until(() => stream.ended)
    expect(answer).toBe("")
  })

  test("SSH is refused while its setting or the SSH server is off", async () => {
    const w = await visitorWorld()
    const reach = () => w.visit({ purpose: "SSH_TLS", name: CONSOLE, tls: SSH }).outcome
    expect(await reach()).toBe("secure")
    w.ctx.config.relay.ssh_enabled = false
    expect(await reach()).toBe(NO_PROTOCOL)
  })

  test("a visitor to a name without a certificate is turned away without any other certificate", async () => {
    const w = await withSites()
    w.ctx.db.run("DELETE FROM relay_certificates WHERE name = ?", CONSOLE)
    const { stream, outcome } = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    expect(await outcome).not.toBe("secure")
    expect(stream.resetWith).toBe("ERR_LOCAL_UNAVAILABLE")
  })
})

describe("what a connection can ask for", () => {
  const apps = async () => {
    const w = await visitorWorld()
    fakeWebVms(w.ctx)
    const [blogPort, shopPort] = [await freePort(), await freePort()]
    await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(blogPort, { name: "blog", subdomain: "blog" }))
    await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(shopPort, { name: "shop", subdomain: "shop" }))
    const answeredBy = (reply: Reply) => (JSON.parse(reply.body) as { env: { PORT: string } }).env.PORT
    return { ...w, blogPort: String(blogPort), shopPort: String(shopPort), answeredBy }
  }
  const raw = (w: Awaited<ReturnType<typeof visitorWorld>>, purpose: Purpose, name: string, text: string) => {
    const { socket } = w.visit({ purpose, name })
    const answer = untilClosed(socket)
    socket.write(text)
    return answer
  }

  test("a connection to the Console gets the Console only", async () => {
    const w = await apps()
    const visitor = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    for (const host of [CONSOLE, `${CONSOLE}:443`, "Demo.Hortus.Me", `${CONSOLE}.`]) {
      expect(await ask(visitor, { host, path: "/api/auth/state" })).toMatchObject({ status: 200 })
    }
    for (const host of [BLOG, SHOP, APPS, `www.${CONSOLE}`, "evil.example"]) {
      expect((await ask(w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE }), { host, path: "/api/auth/state" })).status).toBe(421)
    }
  })

  test("a connection to a site gets that site only", async () => {
    const w = await apps()
    const visitor = w.visit({ purpose: "WEB_HTTP", name: BLOG })
    for (const host of [BLOG, `${BLOG}:443`, `${BLOG}.`, BLOG.toUpperCase()]) expect(w.answeredBy(await ask(visitor, { host }))).toBe(w.blogPort)
    expect(w.answeredBy(await ask(w.visit({ purpose: "WEB_HTTP", name: SHOP })))).toBe(w.shopPort)
    for (const host of [SHOP, CONSOLE, `x.${BLOG}`, APPS, "evil.example"]) {
      expect((await ask(w.visit({ purpose: "WEB_HTTP", name: BLOG }), { host, path: "/api/auth/state" })).status).toBe(421)
    }
  })

  test("a request that changes its host in the middle of a connection is refused and ends it", async () => {
    const w = await apps()
    const first = `GET /one HTTP/1.1\r\nHost: ${BLOG}\r\n\r\n`
    const answers = await raw(w, "WEB_HTTP", BLOG, `${first}GET /two HTTP/1.1\r\nHost: ${SHOP}\r\n\r\n${first}`)
    expect(answers.match(/^HTTP\/1\.1 \d+/gm)).toEqual(["HTTP/1.1 200", "HTTP/1.1 421"])
  })

  test.each([
    ["two Host headers", `GET / HTTP/1.1\r\nHost: ${BLOG}\r\nHost: ${SHOP}\r\n\r\n`],
    ["the same Host header twice", `GET / HTTP/1.1\r\nHost: ${BLOG}\r\nhost: ${BLOG}\r\n\r\n`],
    ["no Host header", "GET / HTTP/1.1\r\nConnection: close\r\n\r\n"],
    ["no Host header in HTTP/1.0", "GET / HTTP/1.0\r\n\r\n"],
    ["an empty Host header", "GET / HTTP/1.1\r\nHost:\r\n\r\n"],
    ["two names in a Host header", `GET / HTTP/1.1\r\nHost: ${BLOG}, ${SHOP}\r\n\r\n`],
    ["a user in the Host header", `GET / HTTP/1.1\r\nHost: x@${BLOG}\r\n\r\n`],
    ["a path in the Host header", `GET / HTTP/1.1\r\nHost: ${BLOG}/x\r\n\r\n`],
    ["an IP address in the Host header", "GET / HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n"],
    ["letters outside ASCII in the Host header", `GET / HTTP/1.1\r\nHost: bl\u00f6g.${APPS}\r\n\r\n`],
  ])("%s is a bad request", async (_, text) => {
    const w = await apps()
    expect(await raw(w, "WEB_HTTP", BLOG, text)).toMatch(/^HTTP\/1\.1 400 /)
    expect(await raw(w, "CONSOLE_HTTP", CONSOLE, text.replaceAll(BLOG, CONSOLE))).toMatch(/^HTTP\/1\.1 400 /)
  })

  test("naming another site in the request line or in forwarding headers doesn't lead there", async () => {
    const w = await apps()
    const inLine = await raw(w, "WEB_HTTP", BLOG, `GET https://${SHOP}/x HTTP/1.1\r\nHost: ${BLOG}\r\nConnection: close\r\n\r\n`)
    expect(inLine).toContain(`"PORT":"${w.blogPort}"`)
    const toConsole = await raw(w, "WEB_HTTP", BLOG, `GET https://${CONSOLE}/api/auth/state HTTP/1.1\r\nHost: ${BLOG}\r\nConnection: close\r\n\r\n`)
    expect(toConsole).toContain(`"PORT":"${w.blogPort}"`)
    const headers = { "x-forwarded-host": SHOP, forwarded: `host=${SHOP}`, "x-original-host": CONSOLE }
    expect(w.answeredBy(await ask(w.visit({ purpose: "WEB_HTTP", name: BLOG }), { headers }))).toBe(w.blogPort)
  })

  test("turning a site off, and moving the Console, is felt by connections that are already open", async () => {
    const w = await apps()
    const reader = w.visit({ purpose: "WEB_HTTP", name: BLOG })
    const admin = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    expect((await ask(reader)).status).toBe(200)
    expect((await ask(admin, { path: "/api/auth/state" })).status).toBe(200)
    w.ctx.db.run("UPDATE workspace_web_sites SET enabled = 0 WHERE subdomain = 'blog'")
    w.ctx.config.console.base_url = "https://moved.hortus.me"
    expect((await ask(reader)).status).toBe(404)
    expect((await ask(admin, { path: "/api/auth/state" })).status).toBe(421)
  })

  test("WebSocket requests follow the same rules", async () => {
    const w = await apps()
    const status = (purpose: Purpose, name: string, host: string) => upgrade(w.visit({ purpose, name }), "/api/login-vms/x/vnc", { headers: { host } }).opened
    expect(await status("CONSOLE_HTTP", CONSOLE, CONSOLE)).toBe(403)
    expect(await status("CONSOLE_HTTP", CONSOLE, BLOG)).toBe(421)
    expect(await status("WEB_HTTP", BLOG, SHOP)).toBe(421)
    expect(await status("WEB_HTTP", BLOG, CONSOLE)).toBe(421)
    expect(await status("WEB_HTTP", BLOG, "not a host")).toBe(400)
  })

  test("what an app sends right before it ends a WebSocket still reaches a slow visitor", async () => {
    const w = await visitorWorld()
    fakeWebVms(w.ctx)
    const answer =
      "Buffer.concat([Buffer.from(`HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\nSec-WebSocket-Accept: ${a}\\r\\n\\r\\n`), Buffer.from([130, 126, 250, 0]), Buffer.alloc(64000), Buffer.from([136, 0])])"
    const accept = 'require("crypto").createHash("sha1").update(`${q.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")'
    const command = `node -e 'require("http").createServer((q, s) => s.end()).on("upgrade", (q, s) => { const a = ${accept}; s.end(${answer}) }).listen(Number(process.env.PORT))'`
    await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort(), { name: "blog", subdomain: "blog", command }))
    const visitor = w.visit({ purpose: "WEB_HTTP", name: BLOG })
    visitor.stream.grants = false
    const { webSocket, opened } = upgrade(visitor, "/live", { headers: { host: BLOG, origin: `https://${BLOG}` } })
    const message = new Promise<Buffer>((resolve) => webSocket.once("message", resolve))
    const ended = new Promise<number>((resolve) => webSocket.once("close", resolve))
    expect(await opened).toBe(101)
    await new Promise((resolve) => setTimeout(resolve, 200))
    visitor.stream.grant(200_000)
    expect((await message).length).toBe(64_000)
    expect(await ended).toBe(1005)
  })

  test("many uploads and their answers pass through one connection whole", async () => {
    const w = await apps()
    const visitor = w.visit({ purpose: "WEB_HTTP", name: BLOG })
    for (let i = 0; i < 20; i++) {
      const body = String.fromCharCode(97 + i).repeat(100_000)
      expect((JSON.parse((await ask(visitor, { method: "POST", body })).body) as { body: string }).body).toBe(body)
    }
  })
})

describe("what works through the relay", () => {
  test("a person signs in to the Console and watches a sign-in browser's screen", async () => {
    const w = await visitorWorld()
    fakeLoginVms(w.ctx)
    await givePassword(w.ctx, w.alice)
    const browser = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    const signedIn = await signIn(browser, "alice")
    expect(signedIn.status).toBe(200)
    const cookie = cookieOf(signedIn)
    const start = await post(browser, "/api/login-vms", { targetScope: `user:${w.alice.id}` }, { cookie })
    const { id } = JSON.parse(start.body) as { id: string }
    const { ticket } = JSON.parse((await post(browser, `/api/login-vms/${id}/ticket`, {}, { cookie })).body) as { ticket: string }
    const screen = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    const headers = { host: CONSOLE, origin: `https://${CONSOLE}`, cookie }
    const { webSocket, opened } = upgrade(screen, `/api/login-vms/${id}/vnc`, { protocols: ["hortus.vnc", ticket], headers })
    let seen = ""
    webSocket.on("message", (data) => (seen += String(data)))
    expect(await opened).toBe(101)
    await until(() => seen === BANNER)
    webSocket.send("key")
    await until(() => seen === `${BANNER}echo:key`)
    expect(w.ctx.runtime.streams.size).toBe(1)
    screen.stream.end()
    await until(() => w.ctx.runtime.streams.size === 0 && !screen.stream.isOpen)
  })

  test("a person signs in over SSH and runs a command", async () => {
    const w = await visitorWorld()
    fakeShellVms(w.ctx)
    const key = addKey(w.ctx, w.alice)
    const { socket, stream } = w.visit({ purpose: "SSH_TLS", name: CONSOLE, tls: SSH })
    const client = await sshConnect(0, w.teamWs, key.private, { sock: socket })
    expect(shellViews(w.ctx, w.alice)[0]!.connections.map(({ address }) => address)).toEqual([VISITOR])
    expect(await run(client, "tr a-z A-Z", { input: "x".repeat(150_000) })).toMatchObject({ stdout: "X".repeat(150_000), code: 0 })
    client.end()
    await until(() => !stream.isOpen && shellViews(w.ctx, w.alice)[0]!.connections.length === 0)
  })
})
