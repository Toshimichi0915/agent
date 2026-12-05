import { expect, test } from "vitest"

import { createCliApp } from "../src/daemon/cli-server.ts"
import { world } from "./helpers.ts"

const STATE = { cookies: [{ name: "sid", value: "s3cr3t-session-cookie", domain: ".example.com", path: "/" }], origins: [] }

test("`hortus cred import-storage-state` stores a file as the named user's personal browser sign-in", async () => {
  const { ctx, alice } = world()
  const app = createCliApp(ctx)
  const post = (body: object) =>
    app.request("/cred/import-storage-state", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

  const ok = await post({ username: "Alice", name: "example-login", targetDomains: ["example.com"], storageState: STATE })
  expect(ok.status).toBe(200)
  const row = ctx.db.get<{ scope: string; kind: string; confidentiality: string; target_domains: string; created_by_user_id: string }>(
    "SELECT * FROM credentials WHERE name = 'example-login'",
  )
  expect(row).toMatchObject({
    scope: `user:${alice.id}`,
    kind: "storage_state",
    confidentiality: "PRIVATE",
    target_domains: '["example.com"]',
    created_by_user_id: alice.id,
  })

  const unknownUser = await post({ username: "nobody", name: "x", targetDomains: ["example.com"], storageState: STATE })
  expect(unknownUser.status).toBe(404)
  const notState = await post({ username: "alice", name: "y", targetDomains: ["example.com"], storageState: { cookies: "nope" } })
  expect(notState.status).toBe(400)
  expect(((await notState.json()) as { error: string }).error).toContain("The file")
  const duplicate = await post({ username: "alice", name: "example-login", targetDomains: ["example.com"], storageState: STATE })
  expect(duplicate.status).toBe(409)
})
