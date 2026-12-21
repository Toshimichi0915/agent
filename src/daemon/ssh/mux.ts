import { Duplex } from "node:stream"

import {
  chunks,
  encodeFrame,
  FIRST_GUEST_ID,
  FRAME,
  FrameReader,
  GUEST_WINDOW,
  u32,
  type ExitStatus,
  type FrameType,
  type OpenRequest,
} from "../../shared/ssh-mux.ts"

export const MAX_CHANNELS = 256
const MAX_WINDOW = 256 * 1024
const MIN_WINDOW = 32 * 1024
const TOTAL_WINDOW = 16 * 1024 * 1024

export const windowFor = (open: number) => Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, Math.floor(TOTAL_WINDOW / Math.max(1, open))))

export type Sink = {
  data(chunk: Buffer, stderr: boolean): void
  eof(): void
  exit(status: ExitStatus): void
  close(): void
}

type Event = { kind: "data"; chunk: Buffer; stderr: boolean } | { kind: "eof" } | { kind: "exit"; status: ExitStatus } | { kind: "close" }

export class MuxChannel {
  readonly id: number
  onDrain: () => void = () => {}
  onClosed: () => void = () => {}
  private readonly mux: ShellMux
  private credit = GUEST_WINDOW
  private allowance: number
  private unconsumed = 0
  private pending: Buffer[] = []
  private pendingEof = false
  private sink: Sink | null = null
  private early: Event[] = []
  private sentClose = false
  private controls = new Map<FrameType, string | object>()
  closed = false

  constructor(mux: ShellMux, id: number, allowance: number) {
    this.mux = mux
    this.id = id
    this.allowance = allowance
  }

  attach(sink: Sink): void {
    this.sink = sink
    for (const event of this.early.splice(0)) this.deliver(event)
  }

  send(data: Buffer): boolean {
    if (this.sentClose) return true
    this.pending.push(...chunks(data))
    this.flush()
    return this.pending.length === 0
  }

  eof(): void {
    this.pendingEof = true
    this.flush()
  }

  resize(cols: number, rows: number): void {
    this.control(FRAME.RESIZE, { cols, rows })
  }

  signal(name: string): void {
    this.control(FRAME.SIGNAL, name)
  }

  close(): void {
    if (this.sentClose) return
    this.sendQueuedControls()
    this.sentClose = true
    this.pending = []
    this.mux.write(FRAME.CLOSE, this.id)
    this.onClosed()
    if (this.closed) this.mux.forget(this)
  }

  consumed(bytes: number): void {
    this.unconsumed -= bytes
    const outstanding = this.allowance + this.unconsumed
    const target = windowFor(this.mux.size)
    if (this.sentClose || outstanding > target / 2) return
    this.mux.write(FRAME.WINDOW_ADJUST, this.id, u32(target - outstanding))
    this.allowance += target - outstanding
  }

  receive(type: FrameType, payload: Buffer): string | null {
    if (type === FRAME.WINDOW_ADJUST) {
      if (payload.length !== 4) return "a malformed window adjustment"
      this.credit += payload.readUInt32BE(0)
      this.flush()
      return null
    }
    if (type === FRAME.CLOSE) {
      this.closed = true
      this.deliver({ kind: "close" })
      if (this.sentClose) this.mux.forget(this)
      else this.close()
      return null
    }
    if (this.sentClose) return null
    if (type === FRAME.DATA || type === FRAME.STDERR) {
      if (payload.length > this.allowance) return "more data than its window allows"
      this.allowance -= payload.length
      this.unconsumed += payload.length
      this.deliver({ kind: "data", chunk: payload, stderr: type === FRAME.STDERR })
    } else if (type === FRAME.EOF) {
      this.deliver({ kind: "eof" })
    } else if (type === FRAME.EXIT_STATUS) {
      const status = parseExit(payload)
      if (!status) return "a malformed exit status"
      this.deliver({ kind: "exit", status })
    } else {
      return `an unexpected frame ${type}`
    }
    return null
  }

  private deliver(event: Event) {
    if (!this.sink) return void this.early.push(event)
    if (event.kind === "data") this.sink.data(event.chunk, event.stderr)
    else if (event.kind === "eof") this.sink.eof()
    else if (event.kind === "exit") this.sink.exit(event.status)
    else this.sink.close()
  }

  private control(type: FrameType, payload: string | object) {
    if (this.sentClose) return
    this.controls.set(type, payload)
    this.mux.sendControls(this)
  }

  sendQueuedControls(): void {
    for (const [type, payload] of this.controls) if (!this.sentClose) this.mux.write(type, this.id, payload)
    this.controls.clear()
  }

  private flush() {
    while (this.pending.length && this.credit > 0 && !this.sentClose) {
      const head = this.pending[0]!
      const size = Math.min(this.credit, head.length)
      this.mux.write(FRAME.DATA, this.id, head.subarray(0, size))
      this.credit -= size
      if (size < head.length) this.pending[0] = head.subarray(size)
      else this.pending.shift()
    }
    if (this.pending.length) return
    if (this.pendingEof && !this.sentClose) {
      this.pendingEof = false
      this.sendQueuedControls()
      this.mux.write(FRAME.EOF, this.id)
    }
    this.onDrain()
  }
}

function parseExit(payload: Buffer): ExitStatus | null {
  try {
    const value = JSON.parse(payload.toString("utf8")) as Record<string, unknown>
    if (Number.isInteger(value.code) && (value.code as number) >= 0 && (value.code as number) <= 255) return { code: value.code as number }
    if (typeof value.signal === "string" && /^[A-Z0-9]{1,16}$/.test(value.signal)) return { signal: value.signal }
  } catch {
    return null
  }
  return null
}

type Opening = { resolve(channel: MuxChannel): void; reject(error: Error): void; channel: MuxChannel }

export class ShellMux {
  private readonly stream: Duplex
  private readonly onViolation: (reason: string) => void
  private readonly channels = new Map<number, MuxChannel>()
  private readonly opening = new Map<number, Opening>()
  private readonly reader = new FrameReader()
  private readonly waitingControls = new Set<MuxChannel>()
  private nextId = 1
  private broken = false
  private readonly maxChannels: number
  onAgent: (conn: number, channel: MuxChannel) => Promise<boolean> = async () => false

  constructor(stream: Duplex, onViolation: (reason: string) => void, maxChannels = MAX_CHANNELS) {
    this.stream = stream
    this.maxChannels = maxChannels
    this.onViolation = onViolation
    stream.on("data", (chunk: Buffer) => this.read(chunk))
    stream.on("error", () => {})
    stream.on("close", () => this.shutdown())
    stream.on("drain", () => {
      const waiting = [...this.waitingControls]
      this.waitingControls.clear()
      for (const channel of waiting) this.sendControls(channel)
    })
  }

  get size(): number {
    return this.channels.size
  }

  open(request: Omit<OpenRequest, "window">): Promise<MuxChannel> {
    if (this.broken) return Promise.reject(new Error("Your SSH sandbox stopped. Connect again to start a new one."))
    if (this.channels.size >= this.maxChannels)
      return Promise.reject(
        new Error(`An SSH sandbox can have at most ${this.maxChannels} terminals, transfers and port forwards open at once. Close some and try again.`),
      )
    const id = this.nextId++
    const window = windowFor(this.channels.size + 1)
    let frame: Buffer
    try {
      frame = encodeFrame(FRAME.OPEN, id, { ...request, window })
    } catch {
      return Promise.reject(new Error("That command is too long to run over SSH. Put it in a script file and run the script instead."))
    }
    const channel = new MuxChannel(this, id, window)
    this.channels.set(id, channel)
    const opened = new Promise<MuxChannel>((resolve, reject) => this.opening.set(id, { resolve, reject, channel }))
    this.stream.write(frame)
    return opened
  }

  connectionClosed(conn: number): void {
    if (!this.broken) this.write(FRAME.CONN_CLOSE, conn)
  }

  write(type: FrameType, id: number, payload?: Buffer | string | object): void {
    if (!this.broken) this.stream.write(encodeFrame(type, id, payload))
  }

  sendControls(channel: MuxChannel): void {
    if (this.stream.writableNeedDrain) this.waitingControls.add(channel)
    else channel.sendQueuedControls()
  }

  forget(channel: MuxChannel): void {
    if (this.channels.get(channel.id) === channel) this.channels.delete(channel.id)
  }

  shutdown(): void {
    if (this.broken) return
    this.broken = true
    for (const { reject } of this.opening.values()) reject(new Error("Your SSH sandbox stopped. Connect again to start a new one."))
    this.opening.clear()
    for (const channel of this.channels.values()) {
      channel.closed = true
      channel.receive(FRAME.CLOSE, Buffer.alloc(0))
    }
    this.channels.clear()
  }

  private violation(reason: string) {
    if (this.broken) return
    this.shutdown()
    this.onViolation(reason)
  }

  private read(chunk: Buffer) {
    let frames
    try {
      frames = this.reader.push(chunk)
    } catch (error) {
      return this.violation((error as Error).message)
    }
    for (const { type, id, payload } of frames) {
      if (this.broken) return
      const problem = this.handle(type, id, payload)
      if (problem) return this.violation(`channel ${id} sent ${problem}`)
    }
  }

  private handle(type: FrameType, id: number, payload: Buffer): string | null {
    if (type === FRAME.AGENT_OPEN) return this.agentOpen(id, payload)
    if (type === FRAME.OPEN_OK || type === FRAME.OPEN_FAIL) {
      const opening = this.opening.get(id)
      if (!opening) return "a reply to a channel that was not opening"
      this.opening.delete(id)
      if (type === FRAME.OPEN_OK) opening.resolve(opening.channel)
      else {
        this.channels.delete(id)
        opening.reject(new Error(`The sandbox could not start that: ${payload.toString("utf8").slice(0, 500) || "it gave no reason."}`))
      }
      return null
    }
    if (type === FRAME.OPEN || type === FRAME.RESIZE || type === FRAME.SIGNAL || type === FRAME.CONN_CLOSE) return `a frame only hortusd may send (${type})`
    if (this.opening.has(id)) return "a frame for a channel before answering its open request"
    const channel = this.channels.get(id)
    if (!channel) return id < this.nextId || id >= FIRST_GUEST_ID ? null : "a frame for a channel that was never opened"
    return channel.receive(type, payload)
  }

  private agentOpen(id: number, payload: Buffer): string | null {
    if (id < FIRST_GUEST_ID || this.channels.has(id) || payload.length !== 4) return "a malformed agent request"
    if (this.channels.size >= MAX_CHANNELS) {
      this.write(FRAME.OPEN_FAIL, id, "Too many channels are open.")
      return null
    }
    const window = windowFor(this.channels.size + 1)
    const channel = new MuxChannel(this, id, window)
    this.channels.set(id, channel)
    void this.onAgent(payload.readUInt32BE(0), channel).then(
      (ok) => {
        if (this.broken || this.channels.get(id) !== channel) return
        if (ok) return this.write(FRAME.OPEN_OK, id, { window })
        this.channels.delete(id)
        this.write(FRAME.OPEN_FAIL, id, "Agent forwarding is not available on this connection.")
      },
      () => {
        if (this.channels.get(id) !== channel) return
        this.channels.delete(id)
        this.write(FRAME.OPEN_FAIL, id, "Agent forwarding failed.")
      },
    )
    return null
  }
}

export class ChannelSocket extends Duplex {
  private readonly channel: MuxChannel
  private owed = 0
  private writeDone: ((error?: Error | null) => void) | null = null
  private brokenOff = false

  constructor(channel: MuxChannel) {
    super({ allowHalfOpen: true })
    let ended = false
    this.channel = channel
    channel.onDrain = () => {
      const done = this.writeDone
      this.writeDone = null
      done?.()
    }
    channel.attach({
      data: (chunk) => {
        if (this.push(chunk)) channel.consumed(chunk.length)
        else this.owed += chunk.length
      },
      eof: () => {
        ended = true
        this.push(null)
      },
      exit: () => {},
      close: () => {
        if (ended && !this.readableEnded) this.once("end", () => this.destroy())
        else if (this.readableLength) this.brokenOff = true
        else this.destroy()
      },
    })
  }

  override read(size?: number): unknown {
    const chunk: unknown = super.read(size)
    if (this.brokenOff && !this.readableLength) this.destroy()
    return chunk
  }

  override _read(): void {
    if (!this.owed) return
    const owed = this.owed
    this.owed = 0
    this.channel.consumed(owed)
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    if (this.channel.send(chunk)) done()
    else this.writeDone = done
  }

  override _final(done: () => void): void {
    this.channel.eof()
    done()
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    this.channel.close()
    this.writeDone?.(error ?? new Error("closed"))
    this.writeDone = null
    done(error)
  }

  destroySoon(): void {
    if (this.writable) this.end()
    if (this.writableFinished) this.destroy()
    else this.once("finish", () => this.destroy())
  }

  setTimeout(): this {
    return this
  }
  setNoDelay(): this {
    return this
  }
  setKeepAlive(): this {
    return this
  }
}
