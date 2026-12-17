export const FRAME = {
  OPEN: 1,
  OPEN_OK: 2,
  OPEN_FAIL: 3,
  DATA: 4,
  STDERR: 5,
  WINDOW_ADJUST: 6,
  RESIZE: 7,
  SIGNAL: 8,
  EOF: 9,
  EXIT_STATUS: 10,
  CLOSE: 11,
  AGENT_OPEN: 12,
  CONN_CLOSE: 13,
} as const

export type FrameType = (typeof FRAME)[keyof typeof FRAME]
export type Frame = { type: FrameType; id: number; payload: Buffer }

export const MAX_PAYLOAD = 64 * 1024
export const GUEST_WINDOW = 256 * 1024
export const FIRST_GUEST_ID = 0x80000000
export const SIGNALS = ["ABRT", "ALRM", "FPE", "HUP", "ILL", "INT", "KILL", "PIPE", "QUIT", "SEGV", "TERM", "USR1", "USR2"]

export type OpenRequest = {
  kind: "shell" | "exec" | "sftp" | "tcp" | "unix"
  conn: number
  window: number
  command?: string
  pty?: { term: string; cols: number; rows: number }
  env?: Record<string, string>
  agent?: boolean
  port?: number
  path?: string
  service?: string
}

export type ExitStatus = { code: number } | { signal: string }

const HEADER = 9
const TYPES = new Set<number>(Object.values(FRAME))

export function encodeFrame(type: FrameType, id: number, payload: Buffer | string | object = Buffer.alloc(0)): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload))
  if (body.length > MAX_PAYLOAD) throw new Error("frame payload too large")
  const header = Buffer.alloc(HEADER)
  header.writeUInt8(type, 0)
  header.writeUInt32BE(id, 1)
  header.writeUInt32BE(body.length, 5)
  return Buffer.concat([header, body])
}

export const u32 = (n: number) => {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(n)
  return buffer
}

export class FrameReader {
  private buffered: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): Frame[] {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk
    const frames: Frame[] = []
    while (this.buffered.length >= HEADER) {
      const type = this.buffered.readUInt8(0)
      const length = this.buffered.readUInt32BE(5)
      if (!TYPES.has(type)) throw new Error(`unknown frame type ${type}`)
      if (length > MAX_PAYLOAD) throw new Error(`frame payload of ${length} bytes is too large`)
      if (this.buffered.length < HEADER + length) break
      frames.push({ type: type as FrameType, id: this.buffered.readUInt32BE(1), payload: Buffer.from(this.buffered.subarray(HEADER, HEADER + length)) })
      this.buffered = this.buffered.subarray(HEADER + length)
    }
    return frames
  }
}

export function chunks(data: Buffer): Buffer[] {
  const parts: Buffer[] = []
  for (let offset = 0; offset < data.length; offset += MAX_PAYLOAD) parts.push(data.subarray(offset, offset + MAX_PAYLOAD))
  return parts
}
