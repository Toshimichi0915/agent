import { randomBytes } from "node:crypto"

import type { Vm } from "./vm.ts"

const CONNECT_TIMEOUT_MS = 10_000
const MAX_QUEUED_BYTES = 1024 * 1024

export type VncLink = { write(data: Buffer): boolean; close(): void }

export async function connectVnc(vm: Pick<Vm, "exec" | "vnc">, receive: (chunk: Buffer, sent: () => void) => void): Promise<VncLink> {
  const stream = vm.vnc
  if (!stream) throw new Error("This VM has no screen.")
  const marker = randomBytes(16).toString("hex")
  let seen: Buffer | null = Buffer.alloc(0)
  let closed = false
  const forward = (chunk: Buffer) => {
    stream.pause()
    receive(chunk, () => stream.resume())
  }
  const onData = (chunk: Buffer) => {
    if (!seen) return forward(chunk)
    seen = Buffer.concat([seen, chunk])
    const at = seen.indexOf(marker)
    if (at < 0) return void (seen = seen.subarray(-marker.length))
    const rest = seen.subarray(at + marker.length)
    seen = null
    if (rest.length) forward(rest)
  }
  const close = () => {
    closed = true
    stream.off("data", onData)
    stream.resume()
  }
  stream.on("data", onData)
  try {
    await vm.exec.call("vnc_connect", { marker }, AbortSignal.timeout(CONNECT_TIMEOUT_MS))
  } catch (error) {
    close()
    throw error
  }
  if (!closed) stream.write(marker)
  return {
    write: (data) => {
      if (closed || stream.writableLength > MAX_QUEUED_BYTES) return false
      stream.write(data)
      return true
    },
    close,
  }
}
