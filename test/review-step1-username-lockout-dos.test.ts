import { expect, test } from "vitest"

import { login, resetPassword } from "../src/daemon/core/auth.ts"
import { world } from "./helpers.ts"

test("an anonymous caller guessing from one address cannot stop a user signing in with the right password from their own address", async () => {
  const { ctx, root, bob } = world()
  const password = await resetPassword(ctx, root, bob.id)
  // 10 wrong guesses from a single attacker address: well under that address's own limit of 30.
  for (let i = 0; i < 10; i++) {
    await expect(login(ctx, { username: "bob", password: `wrong-guess-${i}`, address: "198.51.100.66", device: "attacker" })).rejects.toMatchObject({
      status: 401,
    })
  }
  // bob, from his own network, with the correct password. Today: 429 "Too many sign-in attempts" for 15 minutes,
  // and the attacker can repeat this every 15 minutes for any username (including every System Admin).
  await expect(login(ctx, { username: "bob", password, address: "203.0.113.7", device: "bob's laptop" })).resolves.toEqual(expect.any(String))
})
