import { expect, test } from "vitest"

import { createCliApp } from "../src/daemon/cli-server.ts"
import type { StorageState } from "../src/daemon/core/resources.ts"
import { openJson } from "../src/daemon/crypto.ts"
import { world } from "./helpers.ts"

const STATE = {
  cookies: [
    { name: "sid", value: "example-session-cookie-value", domain: ".example.com", path: "/" },
    { name: "user_session", value: "github-session-cookie-value", domain: "github.com", path: "/" },
  ],
  origins: [{ origin: "https://github.com", localStorage: [{ name: "token", value: "github-local-storage-token" }] }],
}

function post(ctx: ReturnType<typeof world>["ctx"], body: object) {
  return createCliApp(ctx).request("/cred/import-storage-state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

test("an imported sign-in keeps only the cookies and local storage of its --domains, like Login VM Preview & Save", async () => {
  const { ctx } = world()
  expect((await post(ctx, { username: "alice", name: "example-login", targetDomains: ["example.com"], storageState: STATE })).status).toBe(200)
  const row = ctx.db.get<{ encrypted_blob: Buffer }>("SELECT encrypted_blob FROM credentials WHERE name = 'example-login'")!
  const stored = openJson<StorageState>(ctx.key, row.encrypted_blob)
  // The credential says it is for example.com (that is what approval cards compare for overlaps), yet it carries
  // a github.com session that the agent's browser would use and no overlap warning would ever mention.
  expect(stored.cookies.map((c) => c.domain)).toEqual([".example.com"])
  expect(stored.origins).toEqual([])
})

test("importing a file with no sign-in data for the given domains is refused, like Login VM save", async () => {
  const { ctx } = world()
  const res = await post(ctx, { username: "alice", name: "empty", targetDomains: ["example.com"], storageState: { cookies: [], origins: [] } })
  expect(res.status).toBe(400)
})
