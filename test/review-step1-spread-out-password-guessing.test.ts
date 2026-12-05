import { expect, test } from "vitest"

import { login, resetPassword } from "../src/daemon/core/auth.ts"
import { world } from "./helpers.ts"

test("password guesses against one account spread over many addresses are still limited per account", async () => {
  const { ctx, root, bob } = world()
  await resetPassword(ctx, root, bob.id)
  // 30 different IPv6 /64s (one free tunnel-broker /48 holds 65,536 of them), 10 guesses each, all within one 15-minute window.
  const statuses: number[] = []
  for (let net = 0; net < 30; net++) {
    for (let i = 0; i < 10; i++) {
      const address = `2001:db8:${net.toString(16)}:1::${i + 1}`
      statuses.push(
        await login(ctx, { username: "bob", password: `guess-${net}-${i}-password`, address, device: "bot" }).then(
          () => 200,
          (e: { status: number }) => e.status,
        ),
      )
    }
  }
  // Spec ("Password ... rate-limited per IP and username"): one account cannot be guessed at without limit.
  // Today all 300 guesses are checked against bob's password hash (all 401, none 429), and the attacker can repeat every 15 minutes.
  expect(statuses.filter((s) => s === 401).length).toBeLessThan(300)
  expect(statuses).toContain(429)
}, 120_000)
