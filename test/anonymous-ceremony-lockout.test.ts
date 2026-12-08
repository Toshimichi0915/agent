import { expect, test } from "vitest"

import { passkeyLoginOptions } from "../src/daemon/core/auth.ts"
import { testContext } from "./helpers.ts"

// DECISIONS "Ceremony limits ... so a flood of sign-in attempts cannot lock members out." The per-IP limit (60 per /64)
// does not protect the global anonymous cap (10,000): 167 IPv6 /64s, i.e. less than one /56 allocation, fill it, and
// every passkey sign-in is then refused with 429 for the 5-minute ceremony lifetime. Passkey-only users cannot sign in.
test("unauthenticated callers from one /56 cannot lock everyone out of passkey sign-in", async () => {
  const ctx = testContext()
  for (let n = 0; n < 10_000; n++) {
    const address = `2001:db8:0:${Math.floor(n / 60).toString(16)}::1`
    await passkeyLoginOptions(ctx, { address, device: "flood" })
  }
  await expect(passkeyLoginOptions(ctx, { address: "198.51.100.7", device: "member" })).resolves.toHaveProperty("ceremonyId")
}, 120_000)
