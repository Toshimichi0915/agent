import { EventEmitter } from "node:events"
import { expect, test, vi } from "vitest"

type Fake = EventEmitter & { queuedBytes: number; queuedCount: number }
const sockets: Fake[] = []

vi.mock("node:dgram", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:dgram")>()
  const createSocket = (type: string) => {
    if (type !== "udp4") return original.createSocket(type as "udp6")
    const socket = Object.assign(new EventEmitter(), {
      queuedBytes: 0,
      queuedCount: 0,
      send(data: Buffer) {
        socket.queuedBytes += data.length
        socket.queuedCount++
      },
      getSendQueueSize: () => socket.queuedBytes,
      getSendQueueCount: () => socket.queuedCount,
      close() {},
      unref() {},
    })
    sockets.push(socket)
    return socket
  }
  return { ...original, default: { ...original, createSocket }, createSocket }
})

const { configSchema } = await import("../src/daemon/config.ts")
const { buildPolicy } = await import("../src/daemon/net/firewall.ts")
const { Connections } = await import("../src/daemon/net/http.ts")
const { NetStack } = await import("../src/daemon/net/stack.ts")
const { Guest } = await import("./netguest.ts")

// The fake socket stands for a host UDP socket whose kernel send buffer is full (EAGAIN):
// libuv then keeps every further datagram in its own in-memory write queue, with no limit,
// and Node exposes that queue as getSendQueueSize(). TCP has a per-VM budget; UDP has none.
test("a guest flooding UDP faster than the host can send it cannot grow hortusd's memory without bound", async () => {
  const guest = new Guest()
  const network = configSchema.parse({ network: {} }).network
  const stack = new NetStack(guest.link, { policy: () => buildPolicy(network, new Set(), { allow: "global" }), connections: new Connections() })
  try {
    const payload = Buffer.alloc(1400, 0x61)
    for (let i = 0; i < 20_000; i++) guest.udp("93.184.216.34", 9999, payload, 30000)
    await guest.quiet(500)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.queuedBytes).toBeLessThanOrEqual(4 * 1024 * 1024)
  } finally {
    stack.close()
  }
})
