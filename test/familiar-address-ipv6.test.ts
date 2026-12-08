import { expect, test } from "vitest"

import { login, resetPassword } from "../src/daemon/core/auth.ts"
import { world } from "./helpers.ts"

async function exhaustAccount(ctx: Parameters<typeof login>[0], username: string): Promise<void> {
  // A spread-out attacker: 10 /64s x 10 guesses = 100 guesses, the whole account-wide budget.
  for (let net = 0; net < 10; net++) {
    for (let i = 0; i < 10; i++) {
      await login(ctx, { username, password: `guess-${net}-${i}-password`, address: `2001:db8:ff${net}::${i + 1}`, device: "bot" }).catch(() => undefined)
    }
  }
}

test("control: on IPv4 a second device behind the same home address is exempt from the account-wide cap", async () => {
  const { ctx, root, bob } = world()
  const password = await resetPassword(ctx, root, bob.id)
  await login(ctx, { username: "bob", password, address: "203.0.113.7", device: "bob's laptop" })
  await exhaustAccount(ctx, "bob")
  await expect(login(ctx, { username: "bob", password, address: "203.0.113.7", device: "bob's phone" })).resolves.toEqual(expect.any(String))
}, 120_000)

test("on IPv6 a second device in the same /64 as an existing session is exempt from the account-wide cap too", async () => {
  const { ctx, root, bob } = world()
  const password = await resetPassword(ctx, root, bob.id)
  // bob's laptop is signed in from his home /64.
  await login(ctx, { username: "bob", password, address: "2001:db8:1:1::a", device: "bob's laptop" })
  await exhaustAccount(ctx, "bob")
  // bob's phone on the same home network (same /64, its own address, as SLAAC / privacy addresses always give).
  // Every limiter counts a /64 as one client (DECISIONS.md "Rate limits count an IPv6 /64 as one client"),
  // but the "already holds a Console session" exemption compares the raw address, so bob is locked out: 429.
  await expect(login(ctx, { username: "bob", password, address: "2001:db8:1:1::b", device: "bob's phone" })).resolves.toEqual(expect.any(String))
}, 120_000)
