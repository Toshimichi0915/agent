import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import type { DnsTransport } from "../src/daemon/net/dns.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"
import { Connections, createDispatcher, safeFetch } from "../src/daemon/net/http.ts"

test("an unreachable DNS resolver is not reported as an egress block of a name that does not exist", async () => {
  const network = configSchema.parse({}).network
  const unreachable: DnsTransport = async () => {
    throw new Error("DNS query timed out")
  }
  const dispatcher = createDispatcher({
    policy: () => buildPolicy(network, new Set(), { allow: "none" }),
    connections: new Connections(),
    transport: unreachable,
  })
  const error = (await safeFetch("https://example.com/", { dispatcher, redirects: { max: 0 } }).catch((e: Error) => e)) as Error & {
    code?: string
    details?: { reason?: string }
  }
  expect({ code: error.code, reason: error.details?.reason, saysNotAllowed: error.message.includes("is not allowed") }).toEqual({
    code: expect.not.stringMatching(/^egress_blocked$/),
    reason: undefined,
    saysNotAllowed: false,
  })
})
