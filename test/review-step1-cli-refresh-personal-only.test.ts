import { expect, test } from "vitest"
import { createCliApp } from "../src/daemon/cli-server.ts"
import { createCredential } from "../src/daemon/core/resources.ts"
import { openJson } from "../src/daemon/crypto.ts"
import type { StorageState } from "../src/daemon/core/resources.ts"
import { world } from "./helpers.ts"

const state = (value: string) => ({ cookies: [{ name: "sid", value, domain: ".example.com", path: "/" }], origins: [] })

// DECISIONS.md: "`hortus cred import-storage-state` only handles personal sign-ins (`--user`, with `--name` for a new one
// or `--credential` to replace one in place) ... Group and global sign-ins are captured from the Console."
test.each([
  { target: "a global sign-in", as: "root" as const },
  { target: "a group sign-in", as: "alice" as const },
  { target: "another user's personal sign-in", as: "root" as const },
])("`hortus cred import-storage-state --user $as --credential` refuses to replace $target", async ({ target, as }) => {
  const { ctx, root, alice, team } = world()
  const scope = target.startsWith("a global") ? "global" : target.startsWith("a group") ? (`group:${team}` as const) : (`user:${alice.id}` as const)
  const id = createCredential(ctx, root, {
    scope,
    kind: "storage_state",
    name: "shared-login",
    description: "",
    confidentiality: "PRIVATE",
    acl: scope === "global" ? [{ kind: "group", id: team }] : [],
    targetDomains: ["example.com"],
    storageState: state("original-cookie-value"),
  })
  const res = await createCliApp(ctx).request("/cred/import-storage-state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: as, credentialId: id, targetDomains: ["example.com"], storageState: state("replaced-by-cli") }),
  })
  const row = ctx.db.get<{ encrypted_blob: Buffer }>("SELECT encrypted_blob FROM credentials WHERE id = ?", id)!
  expect(openJson<StorageState>(ctx.key, row.encrypted_blob).cookies[0]!.value).toBe("original-cookie-value")
  expect(res.status).not.toBe(200)
})
