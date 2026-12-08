import { createServer, type AddressInfo, type Socket } from "node:net"
import { afterEach, expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"
import { Connections } from "../src/daemon/net/http.ts"
import { NetStack } from "../src/daemon/net/stack.ts"
import { Guest } from "./netguest.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn()
})

test("one guest's TCP connections can't pin an unbounded amount of hortusd memory in total", { timeout: 60_000 }, async () => {
  const sockets: Socket[] = []
  const chunk = Buffer.alloc(4 * 1024 * 1024, 0x62)
  const server = createServer((socket) => {
    sockets.push(socket)
    socket.on("error", () => {})
    socket.write(chunk)
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  const guest = new Guest()
  const stack = new NetStack(guest.link, {
    policy: () => buildPolicy(configSchema.parse({}).network, new Set(), { allow: "global" }),
    connections: new Connections(),
    route: () => ({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }),
  })
  cleanup.push(() => stack.close())

  for (let i = 0; i < 128; i++) {
    await guest.connect("93.184.216.34", 443)
    guest.window = 0
  }
  await guest.quiet(2000)

  type Internals = { tcp: Map<string, { pending: Buffer }> }
  const held = [...(stack as unknown as Internals).tcp.values()].reduce((sum, connection) => sum + connection.pending.length, 0)
  expect(held).toBeLessThan(64 * 1024 * 1024)
})
