import type { Socket } from "node:net"

const V2_SIGNATURE = Buffer.from("0d0a0d0a000d0a515549540a", "hex")
const V1_MAX = 107
const HEADER_TIMEOUT_MS = 5_000

export function parseProxyHeader(data: Buffer): { length: number; address: string | null } | "incomplete" | null {
  if (data.length >= 12 && data.subarray(0, 12).equals(V2_SIGNATURE)) {
    if (data.length < 16) return "incomplete"
    const length = 16 + data.readUInt16BE(14)
    if (data.length < length) return "incomplete"
    const command = data[12]! & 0x0f
    const family = data[13]! >> 4
    if (data[12]! >> 4 !== 2 || command > 1) return null
    if (command === 0) return { length, address: null }
    if (family === 1 && length >= 16 + 12) return { length, address: [...data.subarray(16, 20)].join(".") }
    if (family === 2 && length >= 16 + 36) {
      const words = []
      for (let i = 0; i < 16; i += 2) words.push(data.readUInt16BE(16 + i).toString(16))
      return { length, address: words.join(":") }
    }
    return { length, address: null }
  }
  if (V2_SIGNATURE.subarray(0, data.length).equals(data.subarray(0, V2_SIGNATURE.length))) return "incomplete"
  const end = data.indexOf("\r\n")
  if (end < 0) return data.length < V1_MAX && "PROXY ".startsWith(data.subarray(0, 6).toString("latin1")) ? "incomplete" : null
  const parts = data.subarray(0, end).toString("latin1").split(" ")
  if (parts[0] !== "PROXY" || end + 2 > V1_MAX) return null
  if (parts[1] === "UNKNOWN") return { length: end + 2, address: null }
  if ((parts[1] !== "TCP4" && parts[1] !== "TCP6") || parts.length !== 6) return null
  return { length: end + 2, address: parts[2]! }
}

export function readProxyHeader(socket: Socket): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0)
    const timer = setTimeout(() => finish(new Error("no PROXY header")), HEADER_TIMEOUT_MS)
    const finish = (result: Error | { length: number; address: string | null }) => {
      clearTimeout(timer)
      socket.off("data", onData)
      socket.off("close", onClose)
      socket.pause()
      if (result instanceof Error) return reject(result)
      if (buffered.length > result.length) socket.unshift(buffered.subarray(result.length))
      resolve(result.address)
    }
    const onClose = () => finish(new Error("closed"))
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      const header = parseProxyHeader(buffered)
      if (header === "incomplete") return
      finish(header ?? new Error("malformed PROXY header"))
    }
    socket.on("data", onData)
    socket.once("close", onClose)
  })
}
