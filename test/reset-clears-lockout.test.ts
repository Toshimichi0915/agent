import { expect, test } from "vitest"

import { login, resetPassword } from "../src/daemon/core/auth.ts"
import { world } from "./helpers.ts"

test("after a System Admin resets a locked-out user's password, the user can sign in with the new one", async () => {
  const { ctx, root, bob } = world()
  await resetPassword(ctx, root, bob.id)
  for (let i = 0; i < 10; i++) {
    await expect(login(ctx, { username: "bob", password: `wrong-guess-${i}`, address: `198.51.100.${i}`, device: "test" })).rejects.toMatchObject({
      status: 401,
    })
  }
  const fresh = await resetPassword(ctx, root, bob.id)
  await expect(login(ctx, { username: "bob", password: fresh, address: "203.0.113.7", device: "test" })).resolves.toEqual(expect.any(String))
})
