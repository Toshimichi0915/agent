import { createServer, type Server as NetServer, type Socket } from "node:net"
import { RateLimiterMemory } from "rate-limiter-flexible"
import ssh2, { type AuthContext, type Connection, type ParsedKey, type ServerChannel, type Session } from "ssh2"

import type { SshServer } from "../../shared/model.ts"
import { SIGNALS, type ExitStatus, type OpenRequest } from "../../shared/ssh-mux.ts"
import { waitAtMost } from "../abortable.ts"
import { isLoopback, splitHostPort } from "../config.ts"
import type { Ctx } from "../context.ts"
import { ipKey } from "../core/auth.ts"
import { activeEnrollment } from "../relay/store.ts"
import { openServiceChannel, serviceByHost, serviceNameOf } from "../services/network.ts"
import { fingerprintOf, hostKey, hostKeyFingerprint, keyOwner, recordKeyUse } from "./keys.ts"
import type { MuxChannel } from "./mux.ts"
import { readProxyHeader } from "./proxy.ts"
import { connectShell, disconnected, ShellRefused, stopAllShells, type Shell, type ShellConn } from "./shells.ts"

const AUTH_TIMEOUT_MS = 30_000
const REFUSED_LINGER_MS = 5_000
const GOODBYE_MS = 1_000
const MAX_UNAUTHENTICATED = 32
const MAX_UNAUTHENTICATED_PER_ADDRESS = 8
const MAX_KEY_OFFERS = 10
const MAX_FAILURES = 30
const FAILURE_WINDOW_S = 15 * 60
const MAX_AGENT_CHANNELS = 16
const LOOPBACK_DESTINATIONS = new Set(["127.0.0.1", "localhost", "::1"])
const ACCEPTED_ENV = /^(LANG|LC_[A-Z]+|COLORTERM|NO_COLOR)$/
const CLIENT_WINDOW = 2 * 1024 * 1024
const CLIENT_PACKET = 32 * 1024
const SOMETHING_WRONG = "Something went wrong in hortus. Try again, or ask a System Admin to check the hortusd log."

export function sshEndpoint(ctx: Ctx): { host: string; port: number } | null {
  const { listen, public_host } = ctx.config.ssh
  if (!listen) return null
  if (public_host) return splitHostPort(public_host, 22)
  return { host: new URL(ctx.config.console.base_url).hostname.replace(/^\[|\]$/g, ""), port: splitHostPort(listen, 22)!.port }
}

export function sshServerView(ctx: Ctx): SshServer | null {
  const direct = sshEndpoint(ctx)
  if (!direct) return null
  const { relay, ssh, console } = ctx.config
  const viaRelay = relay.enabled && relay.ssh_enabled && !!activeEnrollment(ctx) && !ctx.runtime.relay?.refusesSsh
  return {
    direct: viaRelay && !ssh.public_host ? null : direct,
    relay: viaRelay ? { host: new URL(console.base_url).hostname, privateAuthority: relay.acme.ca_bundle !== null } : null,
    hostKeyFingerprint: hostKeyFingerprint(ctx),
  }
}

export function reachableOnlyHere(ctx: Ctx): boolean {
  const { listen, public_host, proxy_protocol } = ctx.config.ssh
  const { enabled, ssh_enabled } = ctx.config.relay
  if (!listen || public_host || proxy_protocol || (enabled && ssh_enabled)) return false
  return isLoopback(splitHostPort(listen, 22)!.host) && !isLoopback(new URL(ctx.config.console.base_url).hostname)
}

type Internals = {
  _sock: Socket
  _chanMgr: { add(wrapper: unknown): number }
  _protocol: { openssh_authAgent(id: number, window: number, packet: number): void }
}

function openAgentChannel(client: Connection): Promise<ServerChannel> {
  const internals = client as unknown as Internals
  return new Promise((resolve, reject) => {
    const wrapper = Object.assign((error: Error | undefined, stream: ServerChannel) => (error ? reject(error) : resolve(stream)), {
      type: "auth-agent@openssh.com",
    })
    const id = internals._chanMgr.add(wrapper)
    if (id === -1) return reject(new Error("No free channels."))
    internals._protocol.openssh_authAgent(id, CLIENT_WINDOW, CLIENT_PACKET)
  })
}

const flushed = (stream: NodeJS.WritableStream) => new Promise<void>((resolve) => stream.write(Buffer.alloc(0), () => resolve()))

function sendExit(stream: ServerChannel, status: ExitStatus) {
  try {
    if ("code" in status) stream.exit(status.code)
    else stream.exit(status.signal, false, "")
  } catch {
    stream.exit(255)
  }
}

function bridge(channel: MuxChannel, stream: ServerChannel, session: boolean): void {
  let status: ExitStatus | null = null
  let drained: Promise<unknown> | null = null
  const drain = () => (drained ??= Promise.all([flushed(stream), ...(session ? [flushed(stream.stderr)] : [])]))
  channel.attach({
    data: (chunk, stderr) => (stderr && session ? stream.stderr : stream).write(chunk, () => channel.consumed(chunk.length)),
    eof: () => {
      if (!session) void drain().then(() => stream.eof())
    },
    exit: (exit) => (status = exit),
    close: () =>
      void drain().then(() => {
        if (status) sendExit(stream, status)
        stream.end()
      }),
  })
  stream.on("data", (chunk: Buffer) => {
    if (!channel.send(chunk)) stream.pause()
  })
  channel.onDrain = () => stream.resume()
  stream.on("end", () => channel.eof())
  stream.on("close", () => channel.close())
  stream.on("error", () => channel.close())
}

function refuse(stream: ServerChannel, message: string): void {
  stream.stderr.write(`${message}\r\n`)
  stream.exit(1)
  stream.end()
}

export type SshService = { port: number; accept(socket: Socket, address: string): void; close(): Promise<void> }

export async function startSsh(ctx: Ctx, listen = ctx.config.ssh.listen): Promise<SshService | null> {
  if (!listen) return null
  const { proxy_protocol, keepalive_interval_s, keepalive_count_max } = ctx.config.ssh
  const failures = new RateLimiterMemory({ points: MAX_FAILURES, duration: FAILURE_WINDOW_S })
  const sockets = new Map<Socket, { bucket: string; address: string; authenticated: boolean; offers: Set<string>; signedIn(): void }>()
  const waiting = new Map<string, number>()
  let unauthenticated = 0
  let nextConnId = 1

  const fail = (bucket: string) => void failures.consume(bucket).catch(() => {})
  const ssh = new ssh2.Server({
    hostKeys: [hostKey(ctx).privateKey],
    ident: "hortus",
    keepaliveInterval: keepalive_interval_s * 1000,
    keepaliveCountMax: keepalive_count_max,
  })

  async function admit(socket: Socket, address: string) {
    const bucket = ipKey(address)
    if (unauthenticated >= MAX_UNAUTHENTICATED || (waiting.get(bucket) ?? 0) >= MAX_UNAUTHENTICATED_PER_ADDRESS) return socket.destroy()
    unauthenticated++
    waiting.set(bucket, (waiting.get(bucket) ?? 0) + 1)
    let counted = true
    const timer = setTimeout(() => socket.destroy(), AUTH_TIMEOUT_MS)
    const uncount = () => {
      clearTimeout(timer)
      if (!counted) return
      counted = false
      unauthenticated--
      const left = (waiting.get(bucket) ?? 1) - 1
      if (left) waiting.set(bucket, left)
      else waiting.delete(bucket)
    }
    const state = { bucket, address, authenticated: false, offers: new Set<string>(), signedIn: uncount }
    socket.once("close", () => {
      uncount()
      sockets.delete(socket)
      if (!state.authenticated) fail(bucket)
    })
    sockets.set(socket, state)
    if (((await failures.get(bucket))?.consumedPoints ?? 0) >= MAX_FAILURES) return socket.destroy()
    if (!socket.destroyed) ssh.injectSocket(socket)
  }

  ssh.on("connection", (client) => {
    const socket = (client as unknown as Internals)._sock
    const state = sockets.get(socket)
    client.on("error", () => {})
    if (!state) return client.end()
    let signedIn: { userId: string; keyId: string; keyName: string; workspaceId: string } | null = null

    client.on("authentication", (auth: AuthContext) => {
      if (auth.method !== "publickey") return auth.reject(["publickey"])
      const fingerprint = fingerprintOf(auth.key.data)
      state.offers.add(fingerprint)
      if (state.offers.size > MAX_KEY_OFFERS) {
        auth.reject()
        return client.end()
      }
      const owner = keyOwner(ctx, fingerprint)
      const type = owner?.key.public_key.split(" ")[0]
      const algorithmOk = type === auth.key.algo && (type !== "ssh-rsa" || auth.hashAlgo === "sha256" || auth.hashAlgo === "sha512")
      if (!owner || !algorithmOk) {
        if (auth.signature) fail(state.bucket)
        return auth.reject(["publickey"])
      }
      if (!auth.signature) {
        if (type === "ssh-rsa") auth.key.algo = `rsa-${auth.hashAlgo === "sha512" ? "sha2-512" : "sha2-256"}`
        return auth.accept()
      }
      const key = ssh2.utils.parseKey(owner.key.public_key) as ParsedKey
      if (!key.verify(auth.blob!, auth.signature, auth.hashAlgo)) {
        fail(state.bucket)
        return auth.reject(["publickey"])
      }
      signedIn = { userId: owner.user.id, keyId: owner.key.id, keyName: owner.key.name, workspaceId: auth.username }
      recordKeyUse(ctx, owner.key.id)
      auth.accept()
    })

    client.once("ready", () => {
      state.authenticated = true
      state.signedIn()
      const user = signedIn!
      const streams = new Set<ServerChannel>()
      let agentChannels = 0
      let closing: string | null = null
      let admitted = false
      const conn: ShellConn = {
        id: nextConnId++,
        userId: user.userId,
        workspaceId: user.workspaceId,
        keyId: user.keyId,
        keyName: user.keyName,
        address: state.address,
        since: Date.now(),
        agent: false,
        disconnect: (message) => {
          closing = message
          for (const stream of streams) stream.stderr.write(`\r\n${message}\r\n`)
          if (admitted) setTimeout(() => client.end(), GOODBYE_MS).unref()
        },
        openAgent: async (channel) => {
          if (!conn.agent || agentChannels >= MAX_AGENT_CHANNELS) return false
          agentChannels++
          try {
            const stream = await openAgentChannel(client)
            stream.on("close", () => agentChannels--)
            bridge(channel, stream, false)
            return true
          } catch {
            agentChannels--
            return false
          }
        },
      }
      const admission: Promise<Shell> = connectShell(ctx, conn)
        .then((shell) => {
          if (closing) throw new ShellRefused(closing)
          admitted = true
          return shell
        })
        .catch((error: unknown) => {
          setTimeout(() => client.end(), REFUSED_LINGER_MS).unref()
          if (closing) throw new ShellRefused(closing)
          if (error instanceof ShellRefused) throw error
          console.error("hortusd: SSH connection failed", error)
          throw new ShellRefused(SOMETHING_WRONG)
        })
      admission.catch(() => {})
      let gone = false
      client.once("close", () => {
        gone = true
        disconnected(ctx, conn)
      })

      async function openGuest(request: Omit<OpenRequest, "window" | "conn">): Promise<MuxChannel> {
        const shell = await admission
        if (closing) throw new ShellRefused(closing)
        return shell.mux!.open({ ...request, conn: conn.id }).catch((error: unknown) => {
          throw closing ? new ShellRefused(closing) : error
        })
      }

      async function openService(host: string, port: number): Promise<MuxChannel> {
        const { workspaceId } = await admission
        if (closing) throw new ShellRefused(closing)
        return openServiceChannel(ctx, workspaceId, serviceByHost(ctx, workspaceId, host), port, "other")
      }

      client.on("session", (accept) => {
        const session: Session = accept()
        let pty: OpenRequest["pty"]
        const env: Record<string, string> = {}
        let wantsAgent = false
        let started = false
        let running: MuxChannel | null = null
        session.on("pty", (ok, no, info) => {
          if (started) return no?.()
          pty = { term: info.term, cols: info.cols, rows: info.rows }
          ok?.()
        })
        session.on("env", (ok, no, info) => {
          if (started || !ACCEPTED_ENV.test(info.key) || Object.keys(env).length >= 32 || String(info.val).length > 256) return no?.()
          env[info.key] = String(info.val)
          ok?.()
        })
        session.on("auth-agent", (ok) => {
          wantsAgent = conn.agent = true
          ok?.()
        })
        session.on("window-change", (ok, _no, info) => {
          if (pty) pty = { ...pty, cols: info.cols, rows: info.rows }
          running?.resize(info.cols, info.rows)
          ok?.()
        })
        session.on("signal", (ok, no, info) => {
          if (!SIGNALS.includes(info.name)) return no?.()
          running?.signal(info.name)
          ok?.()
        })
        const run = async (accept: () => ServerChannel | undefined, kind: OpenRequest["kind"], command?: string) => {
          const stream = accept()
          if (!stream) return
          started = true
          let closed = false
          stream.once("close", () => (closed = true))
          const requested = pty
          let channel: MuxChannel
          try {
            channel = await openGuest({ kind, command, pty: kind === "sftp" ? undefined : pty, env, agent: wantsAgent })
          } catch (error) {
            return refuse(stream, (error as Error).message)
          }
          if (closed) return channel.close()
          if (pty && pty !== requested) channel.resize(pty.cols, pty.rows)
          running = channel
          streams.add(stream)
          stream.on("close", () => streams.delete(stream))
          bridge(channel, stream, true)
        }
        session.on("shell", (accept) => void run(accept, "shell"))
        session.on("exec", (accept, _reject, info) => void run(accept, "exec", info.command))
        session.on("subsystem", (accept, reject, info) => (info.name === "sftp" ? void run(accept, "sftp") : reject?.()))
      })

      const forward = async (accept: () => ServerChannel, reject: () => void, open: () => Promise<MuxChannel>) => {
        let channel: MuxChannel
        try {
          channel = await open()
        } catch {
          return reject()
        }
        const stream = gone ? undefined : accept()
        if (!stream) return channel.close()
        bridge(channel, stream, false)
      }
      client.on("tcpip", (accept, reject, info) => {
        if (!(info.destPort >= 1 && info.destPort <= 65535)) return reject()
        if (serviceNameOf(info.destIP)) return void forward(accept, reject, () => openService(info.destIP, info.destPort))
        if (!LOOPBACK_DESTINATIONS.has(info.destIP)) return reject()
        void forward(accept, reject, () => openGuest({ kind: "tcp", port: info.destPort }))
      })
      client.on("openssh.streamlocal", (accept, reject, info) => {
        if (!info.socketPath || Buffer.byteLength(info.socketPath) > 107) return reject()
        void forward(accept, reject, () => openGuest({ kind: "unix", path: info.socketPath }))
      })
    })
  })

  const server: NetServer = createServer((socket) => {
    socket.on("error", () => {})
    if (!proxy_protocol) return void admit(socket, socket.remoteAddress ?? "")
    readProxyHeader(socket).then(
      (source) => void admit(socket, source ?? socket.remoteAddress ?? ""),
      () => socket.destroy(),
    )
  })
  const address = splitHostPort(listen, 22)!
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(address.port, address.host, resolve))
  const port = (server.address() as { port: number }).port
  return {
    port,
    accept: (socket, address) => void (server.listening ? admit(socket, address) : socket.destroy()),
    close: async () => {
      stopAllShells(ctx)
      server.close()
      const ended = [...sockets].map(([socket, { authenticated }]) => {
        const gone = new Promise((resolve) => socket.once("close", resolve))
        if (authenticated) socket.destroySoon()
        else socket.destroy()
        return gone
      })
      await waitAtMost(GOODBYE_MS, Promise.all(ended))
      for (const socket of sockets.keys()) socket.destroy()
    },
  }
}
