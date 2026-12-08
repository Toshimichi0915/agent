import { expect, test } from "vitest"

import type { StorageState } from "../src/daemon/core/resources.ts"
import { openJson } from "../src/daemon/crypto.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

const captured = {
  cookies: [
    { name: "sid", value: "example-session-cookie", domain: ".example.com", path: "/" },
    { name: "bank", value: "unrelated-bank-session-cookie", domain: "bank.test", path: "/" },
  ],
  origins: [{ origin: "https://mail.unrelated.test", localStorage: [{ name: "token", value: "unrelated-token" }] }],
}

const blob = (ctx: ReturnType<typeof world>["ctx"], id: string) =>
  openJson<StorageState>(ctx.key, ctx.db.get<{ encrypted_blob: Buffer }>("SELECT encrypted_blob FROM credentials WHERE id = ?", id)!.encrypted_blob)

// Spec "Streamlined Ephemeral Login VM": stored sign-ins are filtered to target_domains[] (minimal state). The Login VM
// save and the CLI import both run through minimalState; the Console API stores whatever it is given.
test("POST /api/credentials keeps only the sign-in data for targetDomains", async () => {
  const { ctx, alice } = world()
  const api = client(ctx, alice)
  const { id } = await api.json<{ id: string }>("POST", "/api/credentials", {
    scope: `user:${alice.id}`,
    kind: "storage_state",
    name: "example-login",
    confidentiality: "PRIVATE",
    targetDomains: ["example.com"],
    storageState: captured,
  })
  const stored = blob(ctx, id)
  expect(stored.cookies.map((c) => c.domain)).toEqual([".example.com"])
  expect(stored.origins).toEqual([])
})

test("PUT /api/credentials/:id keeps only the sign-in data for targetDomains", async () => {
  const { ctx, alice } = world()
  const api = client(ctx, alice)
  const base = { name: "example-login", confidentiality: "PRIVATE", targetDomains: ["example.com"] }
  const { id } = await api.json<{ id: string }>("POST", "/api/credentials", {
    ...base,
    scope: `user:${alice.id}`,
    kind: "storage_state",
    storageState: { cookies: [captured.cookies[0]], origins: [] },
  })
  await api.json("PUT", `/api/credentials/${id}`, { ...base, storageState: captured })
  expect(blob(ctx, id).cookies.map((c) => c.domain)).toEqual([".example.com"])
})

test("POST /api/credentials refuses an empty sign-in like the Login VM save and the CLI import do", async () => {
  const { ctx, alice } = world()
  const res = await client(ctx, alice)("POST", "/api/credentials", {
    scope: `user:${alice.id}`,
    kind: "storage_state",
    name: "empty-login",
    confidentiality: "PRIVATE",
    targetDomains: ["example.com"],
    storageState: { cookies: [], origins: [] },
  })
  expect(res.status).toBe(400)
})
