import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("a passkey sign-in with a mangled ceremonyId is refused as expired, not answered with a server error", async () => {
  const { ctx } = world()
  const anonymous = client(ctx)
  const { ceremonyId } = await anonymous.json<{ ceremonyId: string }>("POST", "/api/auth/passkey/options")
  const [body, seal] = ceremonyId.split(".") as [string, string]
  // Same number of characters as the real seal, one of them non-ASCII (e.g. a copy/paste or encoding mix-up).
  const mangled = `${body}.${"é"}${seal.slice(1)}`
  const res = await anonymous("POST", "/api/auth/passkey/login", { ceremonyId: mangled, response: { id: "x", rawId: "x", type: "public-key", response: {} } })
  // Today: timingSafeEqual throws "Input buffers must have the same byte length" → 500 "Something went wrong on the server." plus a logged stack trace.
  expect(res.status).toBe(400)
})
