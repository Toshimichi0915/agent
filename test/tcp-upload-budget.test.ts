import { Duplex } from "node:stream"
import { expect, test, vi } from "vitest"

const upstreams: Duplex[] = []

vi.mock("node:net", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:net")>()
  const connect = () => {
    // A remote server that accepts the connection and then never reads:
    // every byte the guest sends stays queued in hortusd's socket buffer.
    const socket = Object.assign(new Duplex({ read() {}, write() {} }), { setNoDelay() {} })
    upstreams.push(socket)
    process.nextTick(() => socket.emit("connect"))
    return socket
  }
  return { ...original, default: { ...original, connect }, connect }
})

const { configSchema } = await import("../src/daemon/config.ts")
const { buildPolicy } = await import("../src/daemon/net/firewall.ts")
const { Connections } = await import("../src/daemon/net/http.ts")
const { NetStack } = await import("../src/daemon/net/stack.ts")
const p = await import("../src/daemon/net/packets.ts")
const { Guest } = await import("./netguest.ts")

// DECISIONS.md (Networking): "One VM cannot pin much daemon memory ... the receive window per
// connection shrinks as the VM opens more connections (32 MiB shared, never below 32 KiB)."
// The limit is recomputed only for new writes: connections opened early keep what they already
// queued, so a guest that opens its connections one after another and fills each before opening
// the next queues 32 MiB × (1 + ln(n/32)) towards the host, not 32 MiB.
test("a guest's uploads to servers that do not read cannot queue more than the VM's 32 MiB budget in hortusd", { timeout: 120_000 }, async () => {
  const guest = new Guest()
  const network = configSchema.parse({ network: {} }).network
  const stack = new NetStack(guest.link, { policy: () => buildPolicy(network, new Set(), { allow: "global" }), connections: new Connections() })
  const segment = Buffer.alloc(60_000, 0x61)
  try {
    for (let i = 0; i < 96; i++) {
      const socket = await guest.connect("93.184.216.34", 443)
      const upstream = upstreams.at(-1)!
      const start = socket.sequence
      for (;;) {
        const before = upstream.writableLength
        socket.raw(p.ACK | p.PSH, segment, (start + before) >>> 0)
        await guest.until(() => upstream.writableLength !== before, 150).catch(() => {})
        if (upstream.writableLength === before) break
      }
    }
    const queued = upstreams.reduce((sum, upstream) => sum + upstream.writableLength, 0)
    expect(queued / 1024 / 1024).toBeLessThanOrEqual(40)
  } finally {
    stack.close()
  }
})
