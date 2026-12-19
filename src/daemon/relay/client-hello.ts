import type { Readable } from "node:stream"

const RECORD_HEADER = 5
const MESSAGE_HEADER = 4
const HANDSHAKE_RECORD = 22
const CLIENT_HELLO = 1
const MAX_RECORD = 16_384
const MAX_CLIENT_HELLO = 16_384
const VERSION_AND_RANDOM = 34
const SERVER_NAME = 0
const HOST_NAME = 0
const ALPN = 16

export type ClientHello = { name: string; protocols: string[] | null }

function must(rule: boolean): void {
  if (!rule) throw new Error("The ClientHello is malformed.")
}

class Fields {
  #left: Buffer

  constructor(bytes: Buffer) {
    this.#left = bytes
  }

  take(length: number): Buffer {
    must(length <= this.#left.length)
    const taken = this.#left.subarray(0, length)
    this.#left = this.#left.subarray(length)
    return taken
  }

  number(bytes: 1 | 2): number {
    return this.take(bytes).readUIntBE(0, bytes)
  }

  vector(lengthBytes: 1 | 2): Buffer {
    return this.take(this.number(lengthBytes))
  }

  list<T>(read: (entry: Fields) => T): T[] {
    const entries = new Fields(this.vector(2))
    const list: T[] = []
    while (entries.#left.length > 0) list.push(read(entries))
    return list
  }
}

function parse(message: Buffer): ClientHello {
  const hello = new Fields(message)
  hello.take(VERSION_AND_RANDOM)
  hello.vector(1)
  hello.vector(2)
  hello.vector(1)
  const extensions = new Map(hello.list((entry) => [entry.number(2), new Fields(entry.vector(2))]))
  const names = extensions.get(SERVER_NAME)?.list((entry) => ({ type: entry.number(1), name: entry.vector(2).toString("latin1") })) ?? []
  must(names.length === 1 && names[0]!.type === HOST_NAME)
  return {
    name: names[0]!.name.toLowerCase(),
    protocols: extensions.get(ALPN)?.list((entry) => entry.vector(1).toString("latin1")) ?? null,
  }
}

function payloadLength(header: Buffer): number {
  must(header.length === RECORD_HEADER && header[0] === HANDSHAKE_RECORD)
  const length = header.readUInt16BE(3)
  must(length > 0 && length <= MAX_RECORD)
  return length
}

function messageLength(header: Buffer): number {
  must(header[0] === CLIENT_HELLO)
  const length = MESSAGE_HEADER + header.readUIntBE(1, 3)
  must(length <= MAX_CLIENT_HELLO)
  return length
}

export function readClientHello(stream: Readable): Promise<ClientHello | null> {
  return new Promise((resolve) => {
    const taken: Buffer[] = []
    const message: Buffer[] = []
    let missing = MESSAGE_HEADER
    let payload = 0
    const finish = (hello: ClientHello | null) => {
      stream.off("readable", onReadable).off("end", giveUp).off("close", giveUp)
      if (hello) stream.unshift(Buffer.concat(taken))
      resolve(hello)
    }
    const giveUp = () => finish(null)
    const onReadable = () => {
      try {
        for (let bytes: Buffer | null; (bytes = stream.read(payload || RECORD_HEADER));) {
          taken.push(bytes)
          if (!payload) {
            payload = payloadLength(bytes)
            continue
          }
          payload = 0
          message.push(bytes)
          missing -= bytes.length
          if (missing > 0) continue
          const start = Buffer.concat(message)
          const length = messageLength(start)
          missing = length - start.length
          if (missing <= 0) return finish(parse(start.subarray(MESSAGE_HEADER, length)))
        }
      } catch {
        giveUp()
      }
    }
    stream.on("readable", onReadable).on("end", giveUp).on("close", giveUp)
  })
}
