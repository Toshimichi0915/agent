import { spawn, spawnSync } from "node:child_process"
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs"
import { connect, createServer, type Server, type Socket } from "node:net"
import { join } from "node:path"
import * as pty from "node-pty"

import {
  chunks,
  encodeFrame,
  FIRST_GUEST_ID,
  FRAME,
  FrameReader,
  GUEST_WINDOW,
  SIGNALS,
  u32,
  type ExitStatus,
  type FrameType,
  type OpenRequest,
} from "../shared/ssh-mux.ts"
import type { Port } from "./port.ts"

export type ShellEnv = { cwd: string; sftpServer: string; agentDir: string; env: NodeJS.ProcessEnv; dial?(request: OpenRequest): Promise<Socket> }

type Source = { pause(): void; resume(): void }
type Channel = {
  id: number
  credit: number
  queue: { type: FrameType; payload: Buffer }[]
  unacked: number
  sentClose: boolean
  source?: Source
  input?(data: Buffer, done: () => void): void
  end?(): void
  abort?(): void
  resize?(cols: number, rows: number): void
  signal?(name: string): void
}

const EXIT_GRACE_MS = 200

export function seedHome(home: string, skel: string): void {
  let names: string[]
  try {
    names = readdirSync(skel)
  } catch {
    return
  }
  for (const name of names) {
    try {
      const content = readFileSync(join(skel, name))
      const fd = openSync(join(home, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644)
      try {
        writeSync(fd, content)
      } finally {
        closeSync(fd)
      }
    } catch {
      continue
    }
  }
}

const normalLocale = (name: string) => name.toLowerCase().replace("utf-8", "utf8")

function installedLocales(): Set<string> {
  const listed = spawnSync("locale", ["-a"], { encoding: "utf8" }).stdout ?? ""
  return new Set(["c", "posix", "c.utf8", ...listed.split("\n").filter(Boolean).map(normalLocale)])
}

export function serveShell(port: Port, options: ShellEnv): { stop(): void } {
  const channels = new Map<number, Channel>()
  const agents = new Map<number, Promise<string | null>>()
  const agentServers = new Map<number, Server>()
  const pendingAgents = new Map<number, (window: number | null) => void>()
  const locales = installedLocales()
  const reader = new FrameReader()
  let nextGuestId = FIRST_GUEST_ID

  const send = (type: FrameType, id: number, payload?: Buffer | string | object) => void port.write(encodeFrame(type, id, payload))

  function flush(channel: Channel) {
    while (channel.queue.length) {
      const head = channel.queue[0]!
      if (head.type === FRAME.DATA || head.type === FRAME.STDERR) {
        if (channel.credit <= 0) break
        const size = Math.min(channel.credit, head.payload.length)
        send(head.type, channel.id, head.payload.subarray(0, size))
        channel.credit -= size
        if (size < head.payload.length) {
          head.payload = head.payload.subarray(size)
          continue
        }
      } else {
        send(head.type, channel.id, head.payload)
      }
      channel.queue.shift()
    }
    if (channel.queue.length) channel.source?.pause()
    else channel.source?.resume()
  }

  function out(channel: Channel, type: FrameType, payload: Buffer | string | object = Buffer.alloc(0)) {
    if (channel.sentClose) return
    if (type === FRAME.DATA || type === FRAME.STDERR) for (const part of chunks(payload as Buffer)) channel.queue.push({ type, payload: part })
    else
      channel.queue.push({ type, payload: Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload)) })
    if (type === FRAME.CLOSE) channel.sentClose = true
    flush(channel)
  }

  function finish(channel: Channel, status?: ExitStatus) {
    if (channel.sentClose) return
    out(channel, FRAME.EOF)
    if (status) out(channel, FRAME.EXIT_STATUS, status)
    out(channel, FRAME.CLOSE)
  }

  function forget(channel: Channel) {
    if (channels.get(channel.id) === channel && channel.sentClose && !channel.queue.length) channels.delete(channel.id)
  }

  function received(channel: Channel, size: number) {
    channel.unacked += size
    if (channel.unacked < GUEST_WINDOW / 2 || channel.sentClose) return
    send(FRAME.WINDOW_ADJUST, channel.id, u32(channel.unacked))
    channel.unacked = 0
  }

  function processEnv(request: OpenRequest, agentSocket: string | null): Record<string, string> {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(options.env)) if (value !== undefined && !key.startsWith("HORTUS_") && key !== "TERM") env[key] = value
    for (const [key, value] of Object.entries(request.env ?? {})) {
      env[key] = (key === "LANG" || key.startsWith("LC_")) && !locales.has(normalLocale(value)) ? "C.UTF-8" : value
    }
    if (request.pty) env.TERM = request.pty.term || "xterm-256color"
    if (agentSocket) env.SSH_AUTH_SOCK = agentSocket
    return env
  }

  function runPty(channel: Channel, file: string, args: string[], request: OpenRequest, env: Record<string, string>) {
    const term = pty.spawn(file, args, { name: env.TERM!, cols: request.pty!.cols || 80, rows: request.pty!.rows || 24, cwd: options.cwd, env, encoding: null })
    const socket = (term as unknown as { _socket: Socket })._socket
    const destroy = socket.destroy.bind(socket)
    let exited = false
    let grace: NodeJS.Timeout | undefined
    const closeSoon = () => {
      if (exited && !grace && !channel.queue.length) grace = setTimeout(() => destroy(), EXIT_GRACE_MS)
    }
    socket.destroy = (error?: Error) => {
      if (error) return destroy(error)
      exited = true
      closeSoon()
      return socket
    }
    channel.source = {
      pause: () => (term.pause(), clearTimeout(grace), (grace = undefined)),
      resume: () => (term.resume(), closeSoon()),
    }
    term.onData((data) => out(channel, FRAME.DATA, Buffer.from(data as unknown as Buffer)))
    term.onExit(({ exitCode, signal }) => finish(channel, signal ? { signal: signalName(signal) } : { code: exitCode }))
    channel.input = (data, done) => (term.write(data as unknown as string), done())
    channel.resize = (cols, rows) => term.resize(Math.max(1, cols), Math.max(1, rows))
    channel.signal = (name) => killGroup(term.pid, name)
    channel.abort = () => ((socket.destroy = destroy), (term as pty.IPty & { destroy(): void }).destroy())
  }

  function runPiped(channel: Channel, file: string, args: string[], env: Record<string, string>) {
    const child = spawn(file, args, { cwd: options.cwd, env, detached: true, stdio: "pipe" })
    const { stdin, stdout, stderr } = child
    let open = 2
    let exit: ExitStatus | null = null
    let finished = false
    let grace: NodeJS.Timeout | undefined
    const done = () => {
      if (!exit || finished) return
      if (open > 0) {
        if (!grace && !channel.queue.length)
          grace = setTimeout(() => ((grace = undefined), (open = 0), stdout.destroy(), stderr.destroy(), done()), EXIT_GRACE_MS)
        return
      }
      finished = true
      clearTimeout(grace)
      stdin.destroy()
      finish(channel, exit)
    }
    channel.source = {
      pause: () => (stdout.pause(), stderr.pause(), clearTimeout(grace), (grace = undefined)),
      resume: () => (stdout.resume(), stderr.resume(), done()),
    }
    stdout.on("data", (data: Buffer) => out(channel, FRAME.DATA, data))
    stderr.on("data", (data: Buffer) => out(channel, FRAME.STDERR, data))
    stdin.on("error", () => {})
    for (const stream of [stdout, stderr]) stream.once("close", () => (open--, done()))
    child.once("exit", (code, signal) => ((exit = signal ? { signal: signal.replace(/^SIG/, "") } : { code: code ?? 0 }), done()))
    child.once("error", (error) => {
      out(channel, FRAME.STDERR, Buffer.from(`${error.message}\n`))
      exit = { code: 127 }
      open = 0
      done()
    })
    channel.input = (data, written) => (stdin.writable ? stdin.write(data, written) : written())
    channel.end = () => stdin.end()
    channel.signal = (name) => child.pid && killGroup(child.pid, name)
    channel.abort = () => {
      stdin.destroy()
      stdout.destroy()
      stderr.destroy()
      if (child.exitCode === null && child.signalCode === null && child.pid) killGroup(child.pid, "HUP")
    }
  }

  function bridgeSocket(channel: Channel, socket: Socket) {
    const stillAccepts = keepReadingWhenWritesFail(socket)
    channel.source = socket
    socket.on("data", (data: Buffer) => out(channel, FRAME.DATA, data))
    socket.on("end", () => stillAccepts() && out(channel, FRAME.EOF))
    socket.on("close", () => out(channel, FRAME.CLOSE))
    socket.on("error", () => {
      const unread = socket.read() as Buffer | null
      if (unread) out(channel, FRAME.DATA, unread)
    })
    channel.input = (data, done) => (socket.writable ? socket.write(data, () => done()) : done())
    channel.end = () => socket.end()
    channel.abort = () => socket.destroy()
  }

  async function agentSocket(conn: number): Promise<string | null> {
    let ready = agents.get(conn)
    if (!ready) agents.set(conn, (ready = listenForAgent(conn)))
    return ready
  }

  async function listenForAgent(conn: number): Promise<string | null> {
    const dir = `${options.agentDir}-${conn}`
    try {
      mkdirSync(dir, { mode: 0o700 })
    } catch {
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) return null
    }
    const path = join(dir, "agent.sock")
    rmSync(path, { force: true })
    const server = createServer((socket) => openAgent(conn, socket))
    agentServers.set(conn, server)
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve)).catch(() => null)
    if (!server.listening) return null
    chmodSync(path, 0o600)
    return path
  }

  function openAgent(conn: number, socket: Socket) {
    const id = nextGuestId++
    const channel: Channel = { id, credit: 0, queue: [], unacked: 0, sentClose: false, abort: () => socket.destroy() }
    channels.set(id, channel)
    socket.pause()
    socket.on("error", () => {})
    pendingAgents.set(id, (window) => {
      if (window === null) {
        channels.delete(id)
        return socket.destroy()
      }
      channel.credit = window
      bridgeSocket(channel, socket)
      socket.resume()
    })
    send(FRAME.AGENT_OPEN, id, u32(conn))
  }

  async function open(id: number, request: OpenRequest) {
    const channel: Channel = { id, credit: request.window, queue: [], unacked: 0, sentClose: false }
    channels.set(id, channel)
    try {
      if (options.dial) {
        bridgeSocket(channel, await options.dial(request))
      } else if (request.kind === "tcp" || request.kind === "unix") {
        const socket = request.kind === "tcp" ? connect({ host: "127.0.0.1", port: request.port! }) : connect(request.path!)
        await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject))
        bridgeSocket(channel, socket)
      } else {
        const agent = request.agent && request.kind !== "sftp" ? await agentSocket(request.conn) : null
        const env = processEnv(request, agent)
        const [file, args] =
          request.kind === "sftp" ? [options.sftpServer, []] : ["/bin/bash", request.kind === "shell" ? ["-l"] : ["-c", request.command ?? ""]]
        if (request.pty && request.kind !== "sftp") runPty(channel, file, args, request, env)
        else runPiped(channel, file, args, env)
      }
    } catch (error) {
      channels.delete(id)
      return send(FRAME.OPEN_FAIL, id, (error as Error).message)
    }
    send(FRAME.OPEN_OK, id)
  }

  function onFrame(type: FrameType, id: number, payload: Buffer) {
    if (type === FRAME.OPEN) return void open(id, JSON.parse(payload.toString("utf8")) as OpenRequest)
    if (type === FRAME.CONN_CLOSE) {
      agentServers.get(id)?.close()
      agentServers.delete(id)
      agents.delete(id)
      return rmSync(`${options.agentDir}-${id}`, { recursive: true, force: true })
    }
    if (type === FRAME.OPEN_OK || type === FRAME.OPEN_FAIL) {
      const pending = pendingAgents.get(id)
      pendingAgents.delete(id)
      return pending?.(type === FRAME.OPEN_OK ? (JSON.parse(payload.toString("utf8")) as { window: number }).window : null)
    }
    const channel = channels.get(id)
    if (!channel) return
    if (type === FRAME.DATA) return channel.input?.(payload, () => received(channel, payload.length))
    if (type === FRAME.WINDOW_ADJUST) return ((channel.credit += payload.readUInt32BE(0)), flush(channel), forget(channel))
    if (type === FRAME.RESIZE) {
      const { cols, rows } = JSON.parse(payload.toString("utf8")) as { cols: number; rows: number }
      return channel.resize?.(cols, rows)
    }
    if (type === FRAME.SIGNAL) return SIGNALS.includes(payload.toString("utf8")) && channel.signal?.(payload.toString("utf8"))
    if (type === FRAME.EOF) return channel.end?.()
    if (type === FRAME.CLOSE) {
      const answered = channel.sentClose && !channel.queue.length
      channel.queue = []
      if (!channel.sentClose) channel.abort?.()
      channel.sentClose = true
      if (!answered) send(FRAME.CLOSE, id)
      channels.delete(id)
    }
  }

  port.onData((chunk) => {
    for (const frame of reader.push(chunk)) {
      try {
        onFrame(frame.type, frame.id, frame.payload)
      } catch (error) {
        console.error("hortus-exec: SSH frame failed", error)
      }
    }
    for (const channel of channels.values()) forget(channel)
  })
  return {
    stop: () => {
      for (const channel of channels.values()) if (!channel.sentClose) channel.abort?.()
      for (const server of agentServers.values()) server.close()
    },
  }
}

function keepReadingWhenWritesFail(socket: Socket): () => boolean {
  const write = socket._write.bind(socket)
  let accepts = true
  socket._writev = undefined
  socket._write = (data, encoding, done) =>
    write(data, encoding, (error) => {
      if (error) accepts = false
      done()
    })
  return () => accepts
}

function killGroup(pid: number, name: string) {
  try {
    process.kill(-pid, `SIG${name}` as NodeJS.Signals)
  } catch {
    return
  }
}

const SIGNAL_NUMBERS: Record<number, string> = {
  1: "HUP",
  2: "INT",
  3: "QUIT",
  4: "ILL",
  6: "ABRT",
  8: "FPE",
  9: "KILL",
  11: "SEGV",
  13: "PIPE",
  14: "ALRM",
  15: "TERM",
  10: "USR1",
  12: "USR2",
}
const signalName = (signal: number) => SIGNAL_NUMBERS[signal] ?? "KILL"
