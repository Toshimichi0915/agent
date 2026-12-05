import { StringDecoder } from "node:string_decoder"

import { capText, EXEC_PROTOCOL, type ExecEvent, type ExecMethod, type ExecReady, type ExecRequest, type ExecResponse } from "../shared/exec.ts"
import type { Handlers } from "./tools.ts"

export type Wire = { onData: (listener: (chunk: Buffer) => void) => void; write: (text: string) => void }

const MAX_REPLY_BYTES = 16 * 1024 * 1024
const MAX_ERROR_BYTES = 4096
const TOO_LARGE = "The answer was too large to send back."

export function serve(wire: Wire, handlers: Partial<Handlers>, kind: string): { emit(event: ExecEvent): void } {
  const running = new Map<number, AbortController>()
  const send = (message: ExecResponse | ExecReady | ExecEvent) => {
    const line = JSON.stringify(message)
    wire.write(`${Buffer.byteLength(line) > MAX_REPLY_BYTES && "id" in message ? JSON.stringify({ id: message.id, error: { message: TOO_LARGE } }) : line}\n`)
  }
  const decoder = new StringDecoder("utf8")
  let buffered = ""

  async function dispatch(request: ExecRequest) {
    if (request.method === "cancel") return running.get((request.params as { id: number }).id)?.abort()
    const handler = handlers[request.method as ExecMethod] as ((params: unknown, signal: AbortSignal) => unknown) | undefined
    const controller = new AbortController()
    running.set(request.id, controller)
    try {
      if (!handler) throw new Error(`Unknown method ${request.method}`)
      send({ id: request.id, result: await handler(request.params, controller.signal) })
    } catch (error) {
      send({ id: request.id, error: { message: capText(error instanceof Error ? error.message : String(error), 0, MAX_ERROR_BYTES) } })
    } finally {
      running.delete(request.id)
    }
  }

  wire.onData((chunk) => {
    buffered += decoder.write(chunk)
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const line = buffered.slice(0, newline)
      buffered = buffered.slice(newline + 1)
      if (line.trim()) void dispatch(JSON.parse(line) as ExecRequest)
    }
  })
  send({ event: "ready", kind, protocol: EXEC_PROTOCOL })
  return { emit: send }
}
