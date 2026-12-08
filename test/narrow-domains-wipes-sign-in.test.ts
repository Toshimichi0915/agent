import { expect, test } from "vitest"

import type { StorageState } from "../src/daemon/core/resources.ts"
import { openJson } from "../src/daemon/crypto.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

const captured = { cookies: [{ name: "sid", value: "example-session-cookie", domain: ".example.com", path: "/" }], origins: [] }

const stored = (ctx: ReturnType<typeof world>["ctx"], id: string) =>
  openJson<StorageState>(ctx.key, ctx.db.get<{ encrypted_blob: Buffer }>("SELECT encrypted_blob FROM credentials WHERE id = ?", id)!.encrypted_blob)

async function signIn() {
  const w = world()
  const api = client(w.ctx, w.alice)
  const { id } = await api.json<{ id: string }>("POST", "/api/credentials", {
    scope: `user:${w.alice.id}`,
    kind: "storage_state",
    name: "example-login",
    confidentiality: "PRIVATE",
    targetDomains: ["example.com"],
    storageState: captured,
  })
  return { ...w, api, id }
}

// DECISIONS "Every way of storing a browser sign-in keeps only the data for its target domains (... narrowing the domains
// later trims the stored state). An empty result is refused." The trim in updateCredential skips the empty check.
test("changing a sign-in's domains to ones it has no data for is refused instead of emptying it", async () => {
  const { ctx, api, id } = await signIn()
  const res = await api("PUT", `/api/credentials/${id}`, { name: "example-login", confidentiality: "PRIVATE", targetDomains: ["other.test"] })
  expect(res.status).toBe(400)
  expect(stored(ctx, id).cookies).toHaveLength(1)
})

test("renaming a sign-in without resending targetDomains does not erase the stored cookies", async () => {
  const { ctx, api, id } = await signIn()
  await api("PUT", `/api/credentials/${id}`, { name: "renamed-login", confidentiality: "PRIVATE" })
  expect(stored(ctx, id).cookies).toHaveLength(1)
})
