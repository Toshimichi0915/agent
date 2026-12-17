import { read, write } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

export type Port = { onData(listener: (chunk: Buffer) => void): void; write(data: Buffer): Promise<void> }

export const EXEC_FD = 3
export const VNC_FD = 4
export const SSH_FD = 4
export const WEB_FD = 4
export const SERVICES_FD = 4

export function openPort(fd: number): Port {
  let writes = Promise.resolve()
  const readChunk = (buffer: Buffer) =>
    new Promise<number>((resolve, reject) => read(fd, buffer, 0, buffer.length, null, (error, bytes) => (error ? reject(error) : resolve(bytes))))
  const writeSome = (data: Buffer, offset: number) =>
    new Promise<number>((resolve, reject) => write(fd, data, offset, (error, bytes) => (error ? reject(error) : resolve(bytes))))
  return {
    onData: async (listener) => {
      const buffer = Buffer.alloc(1 << 16)
      for (;;) {
        const bytes = await readChunk(buffer)
        if (bytes === 0) await sleep(100)
        else listener(Buffer.from(buffer.subarray(0, bytes)))
      }
    },
    write: (data) =>
      (writes = writes.then(async () => {
        for (let offset = 0; offset < data.length;) offset += await writeSome(data, offset)
      })),
  }
}
