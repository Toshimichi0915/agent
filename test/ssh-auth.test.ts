import { spawnSync } from "node:child_process"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { connect, type Socket } from "node:net"
import { join } from "node:path"
import ssh2 from "ssh2"
import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { newId, nowIso } from "../src/daemon/crypto.ts"
import { generateEd25519, parsePublicKey } from "../src/daemon/ssh/keys.ts"
import { parseProxyHeader } from "../src/daemon/ssh/proxy.ts"
import { reachableOnlyHere, sshEndpoint, startSsh } from "../src/daemon/ssh/server.ts"
import { shellViews } from "../src/daemon/ssh/shells.ts"
import { testContext } from "./helpers.ts"
import { closed, openssh, run, sshConnect, sshWorld } from "./ssh-helpers.ts"
import { cleanup } from "./vm-helpers.ts"

const attempt = (port: number, options: Partial<ssh2.ConnectConfig>) =>
  new Promise<string>((resolve) => {
    const client = new ssh2.Client()
    client
      .on("ready", () => (client.end(), resolve("ready")))
      .on("error", (error) => resolve(error.message))
      .on("close", () => resolve("closed"))
    client.connect({ host: "127.0.0.1", port, username: "w_x", readyTimeout: 5000, ...options })
  })

test("OpenSSH's own client signs in with an RSA key only when it signs with SHA-2", async () => {
  const w = await sshWorld()
  const file = join(w.ctx.paths.home, "id_rsa")
  spawnSync("ssh-keygen", ["-q", "-t", "rsa", "-b", "2048", "-N", "", "-f", file])
  const key = parsePublicKey(readFileSync(`${file}.pub`, "utf8"))
  w.ctx.db.run(
    "INSERT INTO user_ssh_keys (id, user_id, name, public_key, fingerprint, created) VALUES (?, ?, 'rsa', ?, ?, ?)",
    newId("sshk"),
    w.bob.id,
    key.line,
    key.fingerprint,
    nowIso(),
  )
  const ssh = (algorithms: string) => openssh(w.ssh.port, file, `${w.teamWs}@127.0.0.1`, "echo signed-in", ["-o", `PubkeyAcceptedAlgorithms=${algorithms}`])
  expect((await ssh("rsa-sha2-256")).stdout).toBe("signed-in\n")
  expect((await ssh("ssh-rsa")).stdout).toBe("")
})

test("a connection offering more than 10 keys is closed", async () => {
  const w = await sshWorld()
  const keys = Array.from({ length: 14 }, () => ssh2.utils.parseKey(generateEd25519().private) as ssh2.ParsedKey)
  let offered = 0
  const outcome = await attempt(w.ssh.port, {
    username: w.teamWs,
    authHandler: (_methods, _partial, next) =>
      offered < keys.length ? next({ type: "publickey", username: w.teamWs, key: keys[offered++]! } as never) : next(false as never),
  })
  expect(outcome).not.toBe("ready")
  expect(offered).toBeLessThan(keys.length)
})

test("an address with 30 failed sign-ins is turned away before it can try again", async () => {
  const w = await sshWorld()
  const stranger = generateEd25519().private
  for (let i = 0; i < 30; i++) expect(await attempt(w.ssh.port, { privateKey: stranger })).toMatch(/authentication methods failed/)
  await expect.poll(() => attempt(w.ssh.port, { privateKey: w.keys.bob.private, username: w.teamWs })).not.toBe("ready")
  expect(await attempt(w.ssh.port, { privateKey: w.keys.bob.private, username: w.teamWs })).not.toMatch(/authentication methods failed/)
})

test("no more than 8 connections from one address may wait to sign in at once", async () => {
  const w = await sshWorld()
  const open = (): Promise<{ socket: Socket; greeted: boolean }> =>
    new Promise((resolve) => {
      const socket = connect(w.ssh.port, "127.0.0.1")
      cleanup(() => socket.destroy())
      socket.once("data", () => resolve({ socket, greeted: true }))
      socket.once("close", () => resolve({ socket, greeted: false }))
    })
  const results = await Promise.all(Array.from({ length: 8 }, open))
  expect(results.every((r) => r.greeted)).toBe(true)
  expect((await open()).greeted).toBe(false)
  results[0]!.socket.destroy()
  await expect.poll(async () => (await open()).greeted).toBe(true)
})

test("behind a local proxy, the PROXY header's address is the one shown for the connection", async () => {
  const w = await sshWorld()
  w.ctx.config.ssh.proxy_protocol = true
  const proxied = (await startSsh(w.ctx, "127.0.0.1:0"))!
  cleanup(() => proxied.close())
  const sock = connect(proxied.port, "127.0.0.1")
  await new Promise((resolve) => sock.once("connect", resolve))
  sock.write("PROXY TCP4 203.0.113.9 127.0.0.1 5555 22\r\n")
  const ssh = await sshConnect(proxied.port, w.teamWs, w.keys.bob.private, { sock })
  await run(ssh, "true")
  expect(shellViews(w.ctx, w.bob)[0]!.connections[0]!.address).toBe("203.0.113.9")
  ssh.end()
  await closed(ssh)
})

test("PROXY headers of both versions are read, and anything else is refused", () => {
  const v2 = (command: number, family: number, body: Buffer) =>
    Buffer.concat([Buffer.from("0d0a0d0a000d0a515549540a", "hex"), Buffer.from([0x20 | command, family, 0, body.length]), body])
  const ipv4 = Buffer.from([198, 51, 100, 7, 127, 0, 0, 1, 0x15, 0xb3, 0, 22])
  const ipv6 = Buffer.concat([Buffer.from("20010db8000000000000000000000042", "hex"), Buffer.alloc(16), Buffer.from([0, 1, 0, 22])])
  expect(parseProxyHeader(Buffer.from("PROXY TCP6 2001:db8::1 ::1 5555 22\r\nSSH-2.0"))).toEqual({ length: 36, address: "2001:db8::1" })
  expect(parseProxyHeader(Buffer.from("PROXY UNKNOWN\r\n"))).toEqual({ length: 15, address: null })
  expect(parseProxyHeader(v2(1, 0x11, ipv4))).toEqual({ length: 28, address: "198.51.100.7" })
  expect(parseProxyHeader(v2(1, 0x21, ipv6))).toEqual({ length: 52, address: "2001:db8:0:0:0:0:0:42" })
  expect(parseProxyHeader(v2(0, 0, Buffer.alloc(0)))).toEqual({ length: 16, address: null })
  expect(parseProxyHeader(Buffer.from("PROXY TCP4 1.2"))).toBe("incomplete")
  expect(parseProxyHeader(Buffer.from("SSH-2.0-OpenSSH_9.9\r\n"))).toBeNull()
})

test("PROXY headers are only accepted on a loopback listener", () => {
  expect(() => configSchema.parse({ ssh: { listen: "0.0.0.0:2222", proxy_protocol: true } })).toThrow("loopback")
  expect(configSchema.parse({ ssh: { listen: "127.0.0.1:2222", proxy_protocol: true } }).ssh.proxy_protocol).toBe(true)
})

test("the Console shows the public SSH address, falling back to the Console's host and the SSH port", () => {
  const ctx = testContext()
  ctx.config.console.base_url = "https://hortus.example.com"
  ctx.config.ssh.listen = "0.0.0.0:2222"
  expect(sshEndpoint(ctx)).toEqual({ host: "hortus.example.com", port: 2222 })
  ctx.config.ssh.public_host = "[2001:db8::5]:22"
  expect(sshEndpoint(ctx)).toEqual({ host: "2001:db8::5", port: 22 })
  ctx.config.ssh.listen = null
  expect(sshEndpoint(ctx)).toBeNull()
})

test("hortusd warns when SSH listens only on loopback while the Console is reachable from elsewhere", () => {
  const ctx = testContext()
  ctx.config.console.base_url = "https://hortus.example.com"
  expect(reachableOnlyHere(ctx)).toBe(true)
  ctx.config.ssh.public_host = "ssh.example.com"
  expect(reachableOnlyHere(ctx)).toBe(false)
  ctx.config.ssh.public_host = null
  ctx.config.relay.enabled = true
  expect(reachableOnlyHere(ctx)).toBe(false)
  ctx.config.relay.ssh_enabled = false
  expect(reachableOnlyHere(ctx)).toBe(true)
  ctx.config.relay.enabled = false
  ctx.config.console.base_url = "http://localhost:7443"
  expect(reachableOnlyHere(ctx)).toBe(false)
})

test("the OpenSSH client accepts the host key, which matches the fingerprint the Console shows", async () => {
  const w = await sshWorld()
  const file = join(w.ctx.paths.home, "id_ed25519")
  writeFileSync(file, w.keys.bob.private)
  chmodSync(file, 0o600)
  const out = await openssh(w.ssh.port, file, `${w.teamWs}@127.0.0.1`, "echo hi", ["-v"])
  expect(out.stdout).toBe("hi\n")
  const snapshot = (await import("./client.ts")).client(w.ctx, w.bob).json("GET", "/api/snapshot")
  expect(out.stderr).toContain(`Server host key: ssh-ed25519 ${(await snapshot).ssh.hostKeyFingerprint}`)
})
