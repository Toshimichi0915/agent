import type { Server } from "node:http"
import { connect, type AddressInfo } from "node:net"
import type { Duplex } from "node:stream"
import { createAdaptorServer } from "@hono/node-server"
import { describe, expect, test, vi } from "vitest"

import { generateEd25519 } from "../src/daemon/ssh/keys.ts"
import { shellViews } from "../src/daemon/ssh/shells.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { APPS, CONSOLE, until } from "./relay-helpers.ts"
import { ask, cookieOf, givePassword, signIn, SSH, upgrade, visitorWorld } from "./relay-visitors.ts"
import { addKey, fakeShellVms, run, sshConnect } from "./ssh-helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { echoApp, fakeWebVms, freePort, hostedSite, send, siteInput } from "./web-helpers.ts"

const BLOG = `blog.${APPS}`
const ONE = "203.0.113.1"
const OTHER = "198.51.100.2"
const HERE = "127.0.0.1"

type World = Awaited<ReturnType<typeof visitorWorld>>

const forged = (address: string) => ({ "x-forwarded-for": address, forwarded: `for=${address}`, "x-real-ip": address })

describe("signing in", () => {
  test.each([false, true])("sign-in limits count each visitor's own address, whatever its headers claim (trust_proxy %s)", async (trust) => {
    const w = await visitorWorld(({ config }) => (config.console.trust_proxy = trust))
    const from = (address: string) => w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE, address })
    const guesser = from(ONE)
    for (let i = 0; i < 30; i++) expect((await signIn(guesser, `nobody-${i}`, "wrong password 1", forged(`192.0.2.${i}`))).status).toBe(401)
    expect((await signIn(from(ONE), "nobody", "wrong password 1", forged("192.0.2.99"))).status).toBe(429)
    expect((await signIn(from(OTHER), "nobody", "wrong password 1", forged(ONE))).status).toBe(401)
  })

  test.each([false, true])("the session list shows the address the relay gives, not the visitor's headers (trust_proxy %s)", async (trust) => {
    const w = await visitorWorld(({ config }) => (config.console.trust_proxy = trust))
    await givePassword(w.ctx, w.alice)
    const addresses = [ONE, "2001:db8::7"]
    let cookie = ""
    for (const address of addresses) {
      const visitor = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE, address })
      cookie = cookieOf(await signIn(visitor, "alice", undefined, forged("192.0.2.1")))
    }
    const reply = await ask(w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE }), { path: "/api/snapshot", headers: { cookie } })
    const { consoleSessions } = JSON.parse(reply.body) as Snapshot
    expect(consoleSessions.map(({ address }) => address).sort()).toEqual(addresses.sort())
  })
})

test("a visitor's forwarding headers don't make hortusd warn about a reverse proxy", async () => {
  const w = await visitorWorld(({ config }) => Object.assign(config.console, { listen: "0.0.0.0:7443", trust_proxy: true }))
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  expect((await signIn(w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE }), "nobody", "wrong password 1", forged(ONE))).status).toBe(401)
  expect(warn).not.toHaveBeenCalled()
  warn.mockRestore()
})

describe("SSH", () => {
  const knock = (w: World, address: string) => w.visit({ purpose: "SSH_TLS", name: CONSOLE, address, tls: SSH }).socket
  const greeted = (socket: Duplex) =>
    new Promise<boolean>((resolve) => {
      socket.on("error", () => {})
      socket.once("data", () => resolve(true))
      socket.once("close", () => resolve(false))
    })
  const direct = (w: World) => {
    const socket = connect(w.ssh.port, HERE)
    cleanup(() => socket.destroy())
    return socket
  }

  test("8 connections from one address may wait to sign in, counted together however they come in", async () => {
    const w = await visitorWorld()
    for (let i = 0; i < 4; i++) {
      expect(await greeted(direct(w))).toBe(true)
      expect(await greeted(knock(w, HERE))).toBe(true)
    }
    expect(await greeted(knock(w, HERE))).toBe(false)
    expect(await greeted(direct(w))).toBe(false)
    expect(await greeted(knock(w, ONE))).toBe(true)
  })

  test("an address with 30 failed sign-ins is turned away, and other visitors are not", async () => {
    const w = await visitorWorld()
    const stranger = generateEd25519().private
    const attempt = (address: string) => sshConnect(0, w.teamWs, stranger, { sock: knock(w, address) }).catch((error: Error) => error.message)
    for (let i = 0; i < 30; i++) expect(await attempt(ONE)).toMatch(/authentication methods failed/)
    await expect.poll(() => greeted(knock(w, ONE))).toBe(false)
    expect(await greeted(knock(w, OTHER))).toBe(true)
  })

  test("the PROXY protocol setting is for the SSH port only, so a visitor can't use its header to give an address", async () => {
    const w = await visitorWorld(({ config }) => (config.ssh.proxy_protocol = true))
    fakeShellVms(w.ctx)
    const key = addKey(w.ctx, w.alice)
    const liar = knock(w, ONE)
    liar.write(`PROXY TCP4 ${OTHER} ${HERE} 1 22\r\n`)
    liar.resume()
    await new Promise((resolve) => liar.once("close", resolve))
    const client = await sshConnect(0, w.teamWs, key.private, { sock: knock(w, ONE) })
    expect(await run(client, "echo hello")).toMatchObject({ stdout: "hello\n" })
    expect(shellViews(w.ctx, w.alice).flatMap(({ connections }) => connections.map(({ address }) => address))).toEqual([ONE])
  })
})

describe("web apps", () => {
  async function hosting(command = echoApp, configure: Parameters<typeof visitorWorld>[0] = () => {}) {
    const w = await visitorWorld(configure)
    fakeWebVms(w.ctx)
    await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort(), { name: "blog", subdomain: "blog", command }))
    const server = createAdaptorServer({ fetch: w.app.fetch }) as Server
    routeByHost(w.ctx, server, w.proxy)
    await new Promise<void>((resolve) => server.listen(0, HERE, resolve))
    cleanup(() => {
      server.closeAllConnections()
      server.close()
    })
    const { port } = server.address() as AddressInfo
    const through = (address: string) => w.visit({ purpose: "WEB_HTTP", name: BLOG, address })
    return { ...w, port, through, directly: () => send(port, { host: BLOG }) }
  }

  test.each([false, true])("an app is told the address the relay gives, not the visitor's headers (trust_proxy %s)", async (trust) => {
    const w = await hosting(echoApp, ({ config }) => (config.console.trust_proxy = trust))
    const seen = async (address: string) => {
      const reply = await ask(w.through(address), {
        headers: { ...forged("192.0.2.1"), "x-forwarded-proto": "http", "x-forwarded-port": "1", "x-forwarded-user": "admin", via: "1.1 me" },
      })
      return (JSON.parse(reply.body) as { headers: Record<string, string> }).headers
    }
    const headers = await seen(ONE)
    expect(headers).toMatchObject({ "x-forwarded-for": ONE, "x-forwarded-proto": "https", "x-forwarded-host": BLOG, "x-forwarded-port": "443" })
    expect(JSON.stringify(headers)).not.toContain("192.0.2.1")
    expect(headers).not.toHaveProperty("x-forwarded-user")
    expect((await seen("2001:db8::7"))["x-forwarded-for"]).toBe("2001:db8::7")
  })

  test("the request limit of a public site counts an address together however it comes in", async () => {
    const w = await hosting(echoApp, ({ config }) => (config.web.public_rate_limit_rpm = 10))
    expect((await w.directly()).status).toBe(200)
    expect((await ask(w.through(HERE))).status).toBe(200)
    expect((await ask(w.through(HERE), { headers: forged(OTHER) })).status).toBe(429)
    expect((await w.directly()).status).toBe(429)
    expect((await ask(w.through(ONE), { headers: forged(HERE) })).status).toBe(200)
  })

  test("the connection limit of a public site counts an address together however it comes in", async () => {
    const holds = `node -e 'require("http").createServer((q, s) => s.write("x")).listen(Number(process.env.PORT), "127.0.0.1")'`
    const w = await hosting(holds, ({ config }) => (config.web.public_max_conns_per_ip = 2))
    const open = async (address: string) => {
      const before = w.ctx.runtime.webStreams.size
      w.through(address).socket.write(`GET / HTTP/1.1\r\nHost: ${BLOG}\r\n\r\n`)
      await until(() => w.ctx.runtime.webStreams.size === before + 1)
    }
    await open(HERE)
    void w.directly().catch(() => {})
    await until(() => w.ctx.runtime.webStreams.size === 2)
    expect((await ask(w.through(HERE))).status).toBe(429)
    expect((await w.directly()).status).toBe(429)
    expect(await upgrade(w.through(HERE), "/", { headers: { host: BLOG } }).opened).toBe(429)
    await open(ONE)
    expect([...w.ctx.runtime.webStreams].map(({ ip }) => ip)).toEqual([HERE, HERE, ONE])
  })
})
