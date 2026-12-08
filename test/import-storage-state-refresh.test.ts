import { expect, test } from "vitest"

import { createCliApp } from "../src/daemon/cli-server.ts"
import type { StorageState } from "../src/daemon/core/resources.ts"
import { openJson } from "../src/daemon/crypto.ts"
import { world } from "./helpers.ts"

const state = (value: string) => ({ cookies: [{ name: "sid", value, domain: ".example.com", path: "/" }], origins: [] })

test("`hortus cred import-storage-state` can refresh an existing sign-in in place (spec: storage_state refresh via Login VM/CLI)", async () => {
  const { ctx } = world()
  const post = (body: object) =>
    createCliApp(ctx).request("/cred/import-storage-state", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  const created = await post({ username: "alice", name: "example-login", targetDomains: ["example.com"], storageState: state("old-session-cookie-value") })
  const { id } = (await created.json()) as { id: string }

  // The spec keeps id, scope, name, ACLs and workspace bindings on refresh; there is no way to say "this credential".
  const refreshed = await post({
    username: "alice",
    name: "example-login",
    credentialId: id,
    targetDomains: ["example.com"],
    storageState: state("new-session-cookie-value"),
  })
  expect(refreshed.status, await refreshed.clone().text()).toBe(200)
  const row = ctx.db.get<{ encrypted_blob: Buffer }>("SELECT encrypted_blob FROM credentials WHERE id = ?", id)!
  expect(openJson<StorageState>(ctx.key, row.encrypted_blob).cookies[0]!.value).toBe("new-session-cookie-value")
})
