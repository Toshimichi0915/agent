import type { Duplex } from "node:stream"

import { EXEC_PROTOCOL, type ExecEvent, type ExecMethods, type ExecReady, type ExecResponse } from "../../shared/exec.ts"

const MAX_LINE_BYTES = 32 * 1024 * 1024
const MAX_LINE_VALUES = 200_000
const [QUOTE, BACKSLASH, COMMA, BRACKET, BRACE] = [34, 92, 44, 91, 123]

function tooManyValues(line: Buffer): boolean {
  let values = 0
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const byte = line[i]
    if (quoted) {
      if (byte === BACKSLASH) i++
      else if (byte === QUOTE) quoted = false
    } else if (byte === QUOTE) quoted = true
    else if ((byte === COMMA || byte === BRACKET || byte === BRACE) && ++values > MAX_LINE_VALUES) return true
  }
  return false
}
export const CANCEL_GRACE_MS = 3000

export class GuestUnresponsive extends Error {
  constructor() {
    super("The VM did not stop the command in time.")
  }
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }

export class ExecChannel {
  readonly ready: Promise<void>
  private readonly pending = new Map<number, Pending>()
  private readonly stream: Duplex
  private nextId = 1
  private partial: Buffer[] = []
  private partialBytes = 0
  private closed: Error | null = null
  private readonly onBroken: () => void
  cancelGraceMs = CANCEL_GRACE_MS
  onEvent: (event: ExecEvent) => void = () => {}

  constructor(stream: Duplex, onBroken: () => void = () => {}) {
    this.stream = stream
    this.onBroken = onBroken
    let markReady!: () => void
    let failReady!: (error: Error) => void
    this.ready = new Promise((resolve, reject) => ((markReady = resolve), (failReady = reject)))
    this.ready.catch(() => {})
    const protocolError = () => {
      this.close(new Error("The VM sent data hortus could not understand, so it was stopped."))
      failReady(this.closed!)
      onBroken()
    }
    const handle = (line: string) => {
      if (!line.trim()) return
      let message: ExecResponse | ExecReady | ExecEvent | null
      try {
        message = JSON.parse(line) as ExecResponse | ExecReady | ExecEvent | null
      } catch {
        return protocolError()
      }
      if (typeof message !== "object" || message === null) return protocolError()
      if ("event" in message) {
        if (message.event !== "ready") return this.onEvent(message)
        if (message.protocol === EXEC_PROTOCOL) markReady()
        else failReady(new Error('The VM image is out of date. Run "hortus image build".'))
        return
      }
      const waiting = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) waiting?.reject(new Error(String(message.error.message)))
      else waiting?.resolve(message.result)
    }
    stream.on("data", (chunk: Buffer) => {
      let start = 0
      while (!this.closed) {
        const newline = chunk.indexOf(10, start)
        const piece = chunk.subarray(start, newline < 0 ? chunk.length : newline)
        this.partial.push(piece)
        this.partialBytes += piece.length
        if (this.partialBytes > MAX_LINE_BYTES) return protocolError()
        if (newline < 0) return
        const line = Buffer.concat(this.partial)
        this.partial = []
        this.partialBytes = 0
        start = newline + 1
        if (tooManyValues(line)) return protocolError()
        handle(line.toString("utf8"))
      }
    })
    const fail = () => {
      this.close(new Error("The VM stopped responding."))
      failReady(this.closed!)
    }
    stream.on("error", fail)
    stream.on("close", fail)
  }

  call<M extends keyof ExecMethods>(method: M, params: ExecMethods[M]["params"], signal?: AbortSignal): Promise<ExecMethods[M]["result"]> {
    if (this.closed) return Promise.reject(this.closed)
    const id = this.nextId++
    let grace: NodeJS.Timeout | undefined
    const cancel = () => {
      this.send({ id: 0, method: "cancel", params: { id } })
      grace = setTimeout(() => {
        this.pending.get(id)?.reject(new GuestUnresponsive())
        this.pending.delete(id)
        this.close(new GuestUnresponsive())
        this.onBroken()
      }, this.cancelGraceMs)
    }
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      signal?.addEventListener("abort", cancel, { once: true })
      this.send({ id, method, params })
      if (signal?.aborted) cancel()
    }).finally(() => {
      clearTimeout(grace)
      signal?.removeEventListener("abort", cancel)
    }) as Promise<ExecMethods[M]["result"]>
  }

  isClosed(): boolean {
    return this.closed !== null
  }

  private send(message: object): void {
    if (!this.closed) this.stream.write(JSON.stringify(message) + "\n")
  }

  close(reason = new Error("The VM was shut down.")): void {
    if (this.closed) return
    this.closed = reason
    this.partial = []
    for (const waiting of this.pending.values()) waiting.reject(reason)
    this.pending.clear()
  }
}
