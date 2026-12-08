import { createSocket } from "node:dgram"
import dnsPacket from "dns-packet"
import { afterEach, expect, test } from "vitest"

import { networkTransport } from "../src/daemon/net/dns.ts"

const sockets: ReturnType<typeof createSocket>[] = []
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close()
})

const bind = (address: string, port = 0) =>
  new Promise<ReturnType<typeof createSocket>>((resolve) => {
    const socket = createSocket("udp4")
    sockets.push(socket)
    socket.bind(port, address, () => resolve(socket))
  })

test("a UDP answer is only accepted from the resolver's address, not from any host using the same source port", async () => {
  const resolver = await bind("127.0.0.1")
  const port = resolver.address().port
  const spoofer = await bind("127.0.0.2", port)
  resolver.on("message", (query, from) => {
    const request = dnsPacket.decode(query)
    const forged = dnsPacket.encode({
      type: "response",
      id: request.id,
      questions: request.questions,
      answers: [{ type: "A", name: "example.com", ttl: 60, data: "6.6.6.6" }],
    })
    spoofer.send(forged, from.port, from.address)
  })
  const query = dnsPacket.encode({ type: "query", id: 4242, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: "A", name: "example.com" }] })
  const outcome = await networkTransport({ ip: "127.0.0.1", port }, query, false).then(
    (answer) => dnsPacket.decode(answer).answers!.map((record) => (record as { data: unknown }).data),
    (error: Error) => error.message,
  )
  expect(outcome).toBe("DNS query timed out")
}, 10_000)
