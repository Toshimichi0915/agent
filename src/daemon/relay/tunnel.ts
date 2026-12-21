import { Duplex } from "node:stream"
import type { WebSocket } from "ws"

import { encodeFrame, ProtocolViolation, type Frame, type Prelude, type ResetCode } from "./frames.ts"

const KIB = 1024
const MIB = 1024 * KIB
const SURE_CREDIT = 32 * KIB
const MAX_CREDIT = 256 * KIB
const SHARED_CREDIT = 16 * MIB
const MAX_EXTRA = 32 * MIB
const MAX_UNWRITTEN = 256 * KIB
const TURN = 16 * KIB
const HALF_CLOSED_MS = 10 * 60_000
const STALLED_MS = 5 * 60_000
const EMPTY = Buffer.alloc(0)

type StreamFrame = Exclude<Frame, { type: "CONTROL" }>

export class RelayStream extends Duplex {
  readonly id: number
  readonly prelude: Prelude
  whenCutOff: ResetCode | null = null
  readonly #tunnel: Tunnel
  #open = true
  #ended = false
  #peerEnded = false
  #credit = SURE_CREDIT
  #peerCredit = SURE_CREDIT
  #held: Buffer = EMPTY
  #heldLength = 0
  #asked = 1
  #unsent: Buffer = EMPTY
  #onSent: ((error?: Error) => void) | null = null
  #halfClosed: NodeJS.Timeout | undefined
  #stalled: NodeJS.Timeout | undefined

  constructor(tunnel: Tunnel, id: number, prelude: Prelude) {
    super()
    this.#tunnel = tunnel
    this.id = id
    this.prelude = prelude
    this.on("error", () => {})
  }

  get waiting(): number {
    return this.readableLength + this.#heldLength
  }

  get committed(): number {
    return this.waiting + this.#peerCredit
  }

  receive(frame: Exclude<StreamFrame, { type: "STREAM_OPEN" }>): void {
    switch (frame.type) {
      case "DATA":
        if (this.#peerEnded) throw new ProtocolViolation(`DATA on stream ${this.id} after its EOF`)
        if (frame.data.length > this.#peerCredit) throw new ProtocolViolation(`more DATA on stream ${this.id} than it has credit for`)
        return this.#deliver(frame.data)
      case "EOF":
        if (this.#peerEnded) throw new ProtocolViolation(`a second EOF on stream ${this.id}`)
        this.#peerEnded = true
        this.#passOn()
        if (!this.destroyed) this.push(null)
        if (this.#ended) this.#close()
        return
      case "WINDOW_ADJUST":
        if (this.#credit + frame.delta > MAX_CREDIT) throw new ProtocolViolation(`more than ${MAX_CREDIT} bytes of credit on stream ${this.id}`)
        this.#credit += frame.delta
        clearTimeout(this.#stalled)
        this.#stalled = undefined
        return this.#queue()
      case "RESET":
        return this.abandon(`The relay ended this stream early (${frame.code}).`)
    }
  }

  sendTurn(): void {
    const size = Math.min(TURN, this.#credit, this.#unsent.length)
    this.#tunnel.sendData(this.id, this.#unsent.subarray(0, size))
    this.#credit -= size
    this.#unsent = this.#unsent.subarray(size)
    if (this.#unsent.length > 0) return this.#queue()
    const sent = this.#onSent
    this.#onSent = null
    sent?.()
  }

  reset(code: ResetCode): void {
    if (this.#open) {
      this.#close()
      this.#tunnel.send({ type: "RESET", stream: this.id, code })
    }
    this.destroy()
  }

  abandon(reason: string): void {
    this.#close()
    this.destroy(new Error(reason))
  }

  override read(size?: number): Buffer | null {
    if (size !== 0) this.#asked = size ?? 1
    const chunk = super.read(size) as Buffer | null
    if (chunk !== null) this.#giveCredit()
    if (this.#isWanted()) this.#passOn()
    return chunk
  }

  override _read(): void {}

  override _writev(chunks: { chunk: Buffer }[], callback: (error?: Error | null) => void): void {
    this.#unsent = Buffer.concat(chunks.map(({ chunk }) => chunk))
    if (this.#unsent.length === 0) return callback()
    this.#onSent = callback
    this.#queue()
  }

  override _final(callback: () => void): void {
    this.#end()
    callback()
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    if (this.whenCutOff && !this.#ended) this.reset(this.whenCutOff)
    else if (error || this.writableLength > 0) this.reset("ERR_NO_ERROR")
    else this.#end()
    this.#unsent = EMPTY
    this.#heldLength = 0
    this.#held = EMPTY
    this.#onSent?.(error ?? new Error("The stream was closed before this was sent."))
    this.#onSent = null
    callback(error)
  }

  #deliver(data: Buffer): void {
    this.#peerCredit -= data.length
    if (this.destroyed) return
    this.#hold(data)
    if (this.#isWanted()) this.#passOn()
  }

  #hold(data: Buffer): void {
    const length = this.#heldLength + data.length
    if (length > this.#held.length) {
      const larger = Buffer.allocUnsafeSlow(Math.max(length, 2 * this.#held.length))
      this.#held.copy(larger, 0, 0, this.#heldLength)
      this.#held = larger
    }
    data.copy(this.#held, this.#heldLength)
    this.#heldLength = length
  }

  #isWanted(): boolean {
    return this.readableLength < this.#asked && this.waiting >= this.#asked
  }

  #passOn(): void {
    if (this.#heldLength === 0) return
    const before = this.readableLength
    const data = this.#held.subarray(0, this.#heldLength)
    this.#held = EMPTY
    this.#heldLength = 0
    this.push(data)
    if (this.readableLength === before) this.#giveCredit()
  }

  #queue(): void {
    if (!this.#open || this.#unsent.length === 0) return
    if (this.#credit > 0) return this.#tunnel.queue(this)
    this.#stalled ??= setTimeout(() => this.reset("ERR_NO_ERROR"), STALLED_MS)
  }

  #giveCredit(): void {
    if (!this.#open || this.#peerEnded || this.destroyed) return
    const delta = this.#tunnel.creditFor(this)
    if (delta === 0) return
    this.#peerCredit += delta
    this.#tunnel.send({ type: "WINDOW_ADJUST", stream: this.id, delta })
  }

  #end(): void {
    if (!this.#open || this.#ended) return
    this.#ended = true
    this.#tunnel.send({ type: "EOF", stream: this.id })
    if (this.#peerEnded) this.#close()
    else this.#halfClosed = setTimeout(() => this.reset("ERR_NO_ERROR"), HALF_CLOSED_MS)
  }

  #close(): void {
    this.#open = false
    clearTimeout(this.#halfClosed)
    clearTimeout(this.#stalled)
    this.#tunnel.forget(this)
  }
}

export class Tunnel {
  readonly #socket: WebSocket
  readonly #maxStreams: number
  readonly #onStream: (stream: RelayStream) => void
  readonly #streams = new Map<number, RelayStream>()
  readonly #ready = new Set<RelayStream>()
  #highest = 0
  #unwritten = 0
  #sending = false

  constructor(socket: WebSocket, maxStreams: number, onStream: (stream: RelayStream) => void) {
    this.#socket = socket
    this.#maxStreams = maxStreams
    this.#onStream = onStream
  }

  receive(frame: StreamFrame): void {
    if (frame.type === "STREAM_OPEN") return this.#accept(frame.stream, frame.prelude)
    if (frame.stream > this.#highest) throw new ProtocolViolation(`a ${frame.type} frame for stream ${frame.stream}, which was never opened`)
    this.#streams.get(frame.stream)?.receive(frame)
  }

  close(): void {
    for (const stream of [...this.#streams.values()]) stream.abandon("The connection to the relay ended.")
  }

  send(frame: StreamFrame): void {
    this.#socket.send(encodeFrame(frame))
  }

  sendData(stream: number, data: Buffer): void {
    this.#unwritten += data.length
    this.#socket.send(encodeFrame({ type: "DATA", stream, data }), () => {
      this.#unwritten -= data.length
      this.#sendReady()
    })
  }

  queue(stream: RelayStream): void {
    this.#ready.add(stream)
    this.#sendReady()
  }

  forget(stream: RelayStream): void {
    this.#streams.delete(stream.id)
    this.#ready.delete(stream)
  }

  creditFor(stream: RelayStream): number {
    const aim = Math.min(MAX_CREDIT, Math.max(SURE_CREDIT, Math.floor(SHARED_CREDIT / this.#streams.size)))
    const committed = stream.committed
    if (committed >= SURE_CREDIT && committed > aim / 2) return 0
    let extra = 0
    for (const other of this.#streams.values()) if (other !== stream) extra += Math.max(0, other.committed - SURE_CREDIT)
    return Math.max(0, Math.min(aim, SURE_CREDIT + Math.max(0, MAX_EXTRA - extra)) - committed)
  }

  #accept(id: number, prelude: Prelude): void {
    if (id <= this.#highest) throw new ProtocolViolation(`stream ${id} opened after stream ${this.#highest}`)
    if (this.#streams.size >= this.#maxStreams) throw new ProtocolViolation(`more than ${this.#maxStreams} streams open at once`)
    this.#highest = id
    const stream = new RelayStream(this, id, prelude)
    this.#streams.set(id, stream)
    try {
      this.#onStream(stream)
    } catch (error) {
      console.error("hortusd: a stream from the relay could not be handled", error)
      stream.reset("ERR_LOCAL_UNAVAILABLE")
    }
  }

  #sendReady(): void {
    if (this.#sending) return
    this.#sending = true
    try {
      for (const stream of this.#ready) {
        if (this.#unwritten + TURN > MAX_UNWRITTEN) break
        this.#ready.delete(stream)
        stream.sendTurn()
      }
    } finally {
      this.#sending = false
    }
  }
}
