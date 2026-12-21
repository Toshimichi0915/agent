import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { existsSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { connect, createServer as createTcpServer, type AddressInfo, type Server, type Socket } from "node:net"
import { join } from "node:path"
import { Duplex, type Duplex as DuplexStream } from "node:stream"
import { buffer, text } from "node:stream/consumers"
import { createServer, type TlsOptions, type TLSSocket } from "node:tls"
import { describe, expect, onTestFinished, test, vi } from "vitest"

import { pipeSsh } from "../src/cli/relay-ssh.ts"
import { opensslProxyCommand } from "../src/shared/ssh.ts"
import { hortus, startHortus } from "./cli-helpers.ts"
import { createFakeCa } from "./fake-ca.ts"
import { testContext } from "./helpers.ts"
import { CONSOLE } from "./relay-helpers.ts"
import { SSH, untilClosed, VISITOR, visitorWorld } from "./relay-visitors.ts"
import { addKey, fakeShellVms, identityFile, openssh, run, sshConnect } from "./ssh-helpers.ts"

const ALPN = "hortus-ssh/1"
const CLI = join(import.meta.dirname, "../src/cli/main.ts")
const ca = createFakeCa()
const localhost = ca.then(({ issue }) => issue("localhost"))

const received = (socket: TLSSocket) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = []
    socket.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks)))
  })

async function listen(server: Server): Promise<number> {
  const open = new Set<Socket>()
  server.on("connection", (socket: Socket) => void open.add(socket.once("close", () => open.delete(socket)).on("error", () => {})))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => {
    for (const socket of open) socket.destroy()
    return new Promise<void>((resolve) => void server.close(() => resolve()))
  })
  return (server.address() as AddressInfo).port
}

async function atServer(serve: (socket: TLSSocket) => void, options: TlsOptions = {}) {
  const { key, cert } = await localhost
  const port = await listen(
    createServer({ key, cert, ALPNProtocols: [ALPN], allowHalfOpen: true, ...options }, (socket) => serve(socket.on("error", () => {}))),
  )
  const { paths } = testContext()
  const bundle = join(paths.home, "ca.pem")
  writeFileSync(bundle, (await ca).cert)
  const home = join(paths.home, "none")
  const args = ["relay", "ssh", "localhost", "--port", String(port), "--ca", bundle]
  return { port, bundle, home, args, env: { HORTUS_HOME: home, HTTPS_PROXY: undefined, https_proxy: undefined } }
}

describe("hortus relay ssh is a clean byte pipe", () => {
  test("every byte arrives unchanged in both directions, with nothing else on stdout and without a daemon", async () => {
    const there = randomBytes(3_000_000)
    const back = randomBytes(3_000_000)
    let sent: Promise<Buffer> | undefined
    const { args, env, home } = await atServer((socket) => {
      sent = received(socket)
      socket.end(back)
    })
    const { child, closed } = startHortus(args, env)
    child.stdin.end(there)
    const [stdout, stderr, code] = await Promise.all([buffer(child.stdout), text(child.stderr), closed])
    expect(stdout.equals(back)).toBe(true)
    expect((await sent!).equals(there)).toBe(true)
    expect([stderr, code]).toEqual(["", 0])
    expect(existsSync(home)).toBe(false)
  })

  test("the end of stdin reaches the server, which can still answer", async () => {
    const { args, env } = await atServer(async (socket) => void socket.end(`got ${await received(socket)}`))
    expect(await hortus(args, env, "everything")).toEqual({ code: 0, stdout: "got everything", stderr: "" })
  })

  test("the end of the server's data closes stdout, while stdin can still be sent", async () => {
    let sent: Promise<Buffer> | undefined
    const { args, env } = await atServer((socket) => {
      sent = received(socket)
      socket.end("bye")
    })
    const { child, closed } = startHortus(args, env)
    expect(await text(child.stdout)).toBe("bye")
    expect(child.exitCode).toBeNull()
    child.stdin.end("last words")
    expect(String(await sent!)).toBe("last words")
    expect(await closed).toBe(0)
  })

  test("a connection that breaks is an error on stderr, and what came before it is still written", async () => {
    const { port, args, env } = await atServer((socket) => void socket.write("part"))
    const between = await listen(
      createTcpServer((socket) => {
        const onward = connect(port, "127.0.0.1")
        socket
          .pipe(onward)
          .on("error", () => {})
          .pipe(socket)
        setTimeout(() => socket.resetAndDestroy(), 1000)
      }),
    )
    args.splice(args.indexOf(String(port)), 1, String(between))
    const { child, closed } = startHortus(args, env)
    const [stdout, stderr] = await Promise.all([text(child.stdout), text(child.stderr)])
    expect(stdout).toBe("part")
    expect(stderr).toMatch(/^hortus: The connection to localhost was lost( \(ECONNRESET\))?\.\n$/)
    expect(await closed).toBe(1)
  })

  test("it ends when nobody reads its output any more", async () => {
    const { args, env } = await atServer((socket) => void socket.on("data", () => socket.write(randomBytes(100_000))))
    const { child, closed } = startHortus(args, env)
    child.stdout.destroy()
    child.stdin.write("x")
    expect(await closed).toBe(1)
  })
})

describe("hortus relay ssh refuses", () => {
  const refused = async (options: TlsOptions, message: RegExp, change: (args: string[]) => string[] = (args) => args) => {
    const { args, env } = await atServer(() => {}, options)
    expect(await hortus(change(args), env)).toEqual({ code: 1, stdout: "", stderr: expect.stringMatching(message) })
  }

  test("a server without TLS 1.3", () => refused({ maxVersion: "TLSv1.2" }, /^hortus: localhost:\d+ doesn't support TLS 1\.3/))
  test("a server that doesn't pick the SSH protocol", () =>
    refused({ ALPNProtocols: undefined }, /^hortus: localhost:\d+ isn't a hortus Relay \(it doesn't offer hortus-ssh\/1\)/))
  test("a server that refuses the SSH protocol, saying how to turn it on", () =>
    refused({ ALPNProtocols: ["http/1.1"] }, /^hortus: localhost doesn't accept SSH through the relay\. .*relay settings/))
  test("a certificate it can't check, naming the option of this command and not a setting of the server", () =>
    refused({}, /^hortus: The certificate of localhost:\d+ can't be trusted(?!.*relay\.ca_bundle).*--ca/, (args) => args.slice(0, -2)))
  test.each(["localhost:443", "https://localhost", "localhost/"])("%s, because only a name is a host, saying so", (host) =>
    refused({}, /isn't a host name\. Give only the name.*--port/, (args) => args.map((arg) => (arg === "localhost" ? host : arg))),
  )
  test("a port where nothing listens, speaking of the computer it runs on", async () => {
    const closed = createTcpServer()
    const port = await listen(closed)
    await new Promise((resolve) => closed.close(resolve))
    const { code, stderr } = await hortus(["relay", "ssh", "localhost", "--port", String(port)], { HTTPS_PROXY: "" })
    expect(code).toBe(1)
    expect(stderr).toContain("this computer's firewall")
    expect(stderr).not.toContain("this server's")
  })
  test("a port that isn't one", () => refused({}, /^hortus: --port must be a number from 1 to 65535, not "ssh"\.\n$/, (args) => [...args, "--port", "ssh"]))

  test("a server that doesn't answer within 15 seconds", async () => {
    vi.stubEnv("HTTPS_PROXY", "")
    const silent = createTcpServer()
    const port = await listen(silent)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    onTestFinished(() => {
      vi.useRealTimers()
      vi.unstubAllEnvs()
    })
    const given = vi.fn<(error: Error) => void>()
    const ended = pipeSsh("localhost", port, undefined).catch(given)
    await once(silent, "connection")
    await vi.advanceTimersByTimeAsync(14_999)
    expect(given).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await ended
    expect(given.mock.calls[0]![0].message).toBe(`localhost:${port} didn't answer within 15 seconds.`)
  })

  test.each([
    ["unrecognized_name", 112, "isn't a name that this relay serves"],
    ["internal_error", 80, "can't be reached at the moment"],
  ])("a relay's alert %s, in plain words", async (_name, alert, message) => {
    const port = await listen(
      createHttpServer()
        .removeAllListeners("connection")
        .on("connection", (socket: Socket) => {
          socket.once("data", () => socket.end(Buffer.from([0x15, 3, 3, 0, 2, 2, alert])))
        }),
    )
    const { env } = await atServer(() => {})
    expect(await hortus(["relay", "ssh", "localhost", "--port", String(port)], env)).toEqual({
      code: 1,
      stdout: "",
      stderr: expect.stringContaining(`hortus: localhost ${message}`),
    })
  })
})

describe("SSH through a proxy and the relay", () => {
  async function behindProxy() {
    const world = await visitorWorld()
    fakeShellVms(world.ctx)
    const key = addKey(world.ctx, world.alice)
    const targets: string[] = []
    const proxy = createHttpServer()
    proxy.on("connect", ({ url }, socket: DuplexStream) => {
      targets.push(url!)
      const stream = world.peer.open({ purpose: "SSH_TLS", name: CONSOLE, address: VISITOR })
      socket.write("HTTP/1.1 200 OK\r\n\r\n")
      socket
        .on("error", () => {})
        .pipe(stream.on("error", () => {}))
        .pipe(socket)
    })
    const port = await listen(proxy)
    const bundle = join(world.ctx.paths.home, "acme-ca.pem")
    writeFileSync(bundle, world.trusted)
    const env = { HORTUS_HOME: join(world.ctx.paths.home, "none"), HTTPS_PROXY: `http://127.0.0.1:${port}` }
    return { ...world, key, targets, bundle, env }
  }

  test("an SSH client runs commands, and the server sees the visitor's address", async () => {
    const { key, aliceWs, targets, bundle, env } = await behindProxy()
    const { child, closed } = startHortus(["relay", "ssh", CONSOLE, "--ca", bundle], env)
    const client = await sshConnect(0, aliceWs, key.private, { sock: Duplex.from({ writable: child.stdin, readable: child.stdout }) as never })
    expect(await run(client, "cat | wc -c; echo done", { input: "x".repeat(90_000) })).toMatchObject({ stdout: "90000\ndone\n", code: 0 })
    expect(targets).toEqual([`${CONSOLE}:443`])
    client.end()
    expect(await closed).toBe(0)
  })

  test("people who are connected are told that the server shuts down, before the connection to the relay closes", async () => {
    const { key, aliceWs, ssh, visit, connection } = await behindProxy()
    const { socket } = visit({ purpose: "SSH_TLS", name: CONSOLE, address: VISITOR, tls: SSH })
    const client = await sshConnect(0, aliceWs, key.private, { sock: socket })
    const stderr = new Promise<string>((resolve, reject) => {
      client.exec("echo ready; sleep 60", (error, stream) => {
        if (error) return reject(error)
        let text = ""
        stream.stderr.on("data", (chunk: Buffer) => (text += chunk))
        stream.on("data", () => void ssh.close().then(() => connection.close("daemon_shutdown")))
        stream.on("close", () => resolve(text))
      })
    })
    expect(await stderr).toContain("The hortus server is shutting down.")
  })

  test("someone who doesn't read any more can't hold up the shutdown, and nobody new is let in during it", async () => {
    const { key, aliceWs, ssh, visit, peer } = await behindProxy()
    const { socket, stream } = visit({ purpose: "SSH_TLS", name: CONSOLE, address: VISITOR, tls: SSH })
    const client = await sshConnect(0, aliceWs, key.private, { sock: socket })
    const started = new Promise<void>((resolve, reject) => {
      client.exec("cat /dev/zero", (error, channel) => (error ? reject(error) : channel.once("data", () => resolve())))
    })
    await started
    stream.pause()
    stream.removeAllListeners("data")
    const begun = performance.now()
    const closed = ssh.close()
    const late = visit({ purpose: "SSH_TLS", name: CONSOLE, address: VISITOR, tls: SSH })
    expect(await late.outcome).toBe("secure")
    expect(await untilClosed(late.socket)).toBe("")
    await closed
    expect(performance.now() - begun).toBeLessThan(2000)
    await peer.sync()
  })

  test("OpenSSH works with it as its ProxyCommand and ends with the command", async () => {
    const { ctx, key, aliceWs, bundle, env } = await behindProxy()
    const set = Object.entries(env).map(([name, value]) => `${name}=${value}`)
    const command = ["env", ...set, process.execPath, CLI, "relay", "ssh", "%h", "--ca", bundle].join(" ")
    const file = identityFile(ctx.paths.home, key.private)
    const { stdout, stderr } = await openssh(22, file, `${aliceWs}@${CONSOLE}`, "echo through the relay", ["-n", "-o", `ProxyCommand=${command}`])
    expect(stdout, stderr).toBe("through the relay\n")
  })

  test("OpenSSH works without the hortus command too, with the openssl command that the Console shows", async () => {
    const { ctx, key, aliceWs, bundle, env } = await behindProxy()
    const command = `${opensslProxyCommand(bundle)} -proxy ${new URL(env.HTTPS_PROXY).host}`
    const file = identityFile(ctx.paths.home, key.private)
    const { stdout, stderr } = await openssh(22, file, `${aliceWs}@${CONSOLE}`, "echo through the relay", ["-n", "-o", `ProxyCommand=${command}`])
    expect(stdout, stderr).toBe("through the relay\n")
  })
})
