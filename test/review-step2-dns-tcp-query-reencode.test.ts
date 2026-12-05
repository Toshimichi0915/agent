import { createServer, type AddressInfo, type Socket } from "node:net"
import { afterEach, expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { guestDnsExchange, networkTransport } from "../src/daemon/net/dns.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn()
})

function compressedQuery(): Buffer {
  const label = (text: string) => Buffer.concat([Buffer.from([text.length]), Buffer.from(text)])
  const name = Buffer.concat([label("a".repeat(60)), label("b".repeat(60)), label("c".repeat(60)), label("d".repeat(60)), label("com"), Buffer.from([0])])
  const question = Buffer.concat([name, Buffer.from([0, 1, 0, 1])])
  const record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, 1, 2, 3, 4])
  const count = Math.floor((0xffff - 12 - question.length) / record.length)
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x1234, 0)
  header.writeUInt16BE(0x0100, 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(count, 10)
  return Buffer.concat([header, question, ...Array.from({ length: count }, () => record)])
}

test("a guest DNS-over-TCP query that grows past 64 KiB when re-encoded doesn't throw out of a socket handler", async () => {
  const sockets: Socket[] = []
  const resolver = createServer((socket) => {
    sockets.push(socket)
    socket.on("error", () => {})
  })
  await new Promise<void>((done) => resolver.listen(0, "127.0.0.1", done))
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy()
    resolver.close()
  })
  const port = (resolver.address() as AddressInfo).port

  const uncaught: Error[] = []
  const onUncaught = (error: Error) => uncaught.push(error)
  process.prependListener("uncaughtException", onUncaught)
  cleanup.push(() => process.removeListener("uncaughtException", onUncaught))

  const query = compressedQuery()
  expect(query.length).toBeLessThanOrEqual(0xffff)
  const policy = buildPolicy(configSchema.parse({}).network, new Set(), { allow: "global" })
  const answer = await guestDnsExchange(policy, query, true, (_server, raw, tcp) => networkTransport({ ip: "127.0.0.1", port }, raw, tcp))

  expect(uncaught).toEqual([])
  expect(answer).not.toBeNull()
}, 20_000)
