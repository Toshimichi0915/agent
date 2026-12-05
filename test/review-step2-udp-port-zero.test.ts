import { afterEach, expect, test, vi } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"
import { Connections } from "../src/daemon/net/http.ts"
import { NetStack } from "../src/daemon/net/stack.ts"
import { Guest } from "./netguest.ts"

afterEach(() => vi.restoreAllMocks())

test("a guest's UDP datagrams to port 0 are dropped quietly instead of logging a stack trace and holding a socket each", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})
  const guest = new Guest()
  const connections = new Connections()
  const network = configSchema.parse({ network: {} }).network
  const stack = new NetStack(guest.link, { policy: () => buildPolicy(network, new Set(), { allow: "global" }), connections })
  try {
    for (let srcPort = 20000; srcPort < 20050; srcPort++) guest.udp("93.184.216.34", 0, Buffer.from("x"), srcPort)
    await guest.quiet(100)
    expect(errors).not.toHaveBeenCalled()
    expect(connections.size).toBe(0)
  } finally {
    stack.close()
  }
})
