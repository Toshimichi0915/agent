import { expect, test } from "vitest"

import { generateEd25519 } from "../src/daemon/ssh/keys.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("pasting a key you already added says it is already on your list instead of asking you to create a new key", async () => {
  const w = world()
  const alice = client(w.ctx, w.alice)
  const key = generateEd25519().public
  await alice.json("POST", "/api/me/ssh-keys", { name: "laptop", publicKey: key })
  const again = await alice("POST", "/api/me/ssh-keys", { name: "laptop again", publicKey: key })
  expect(again.status).toBe(409)
  const { message } = ((await again.json()) as { error: { message: string } }).error
  expect(message).toMatch(/laptop/)
  expect(message).not.toMatch(/create a new key/)
})
