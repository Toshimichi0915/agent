import { expect, test } from "vitest"

import { createCredential } from "../src/daemon/core/resources.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("a member who cannot delete or un-publish their PUBLIC personal credential is not told they tried to make it PUBLIC", async () => {
  const { ctx, root, alice } = world()
  const id = createCredential(ctx, root, {
    scope: `user:${alice.id}`,
    kind: "env",
    name: "shared-token",
    description: "",
    confidentiality: "PUBLIC",
    acl: [],
    targetDomains: [],
    env: [{ key: "TOKEN", value: "v", secret: true }],
  })
  const api = client(ctx, alice)

  const del = await api("DELETE", `/api/credentials/${id}`)
  expect(del.status).toBe(403)
  expect(((await del.json()) as { error: { message: string } }).error.message).not.toMatch(/make this PUBLIC/)

  const edit = await api("PUT", `/api/credentials/${id}`, { name: "shared-token", confidentiality: "PRIVATE", env: [{ key: "TOKEN", value: null }] })
  expect(edit.status).toBe(403)
  expect(((await edit.json()) as { error: { message: string } }).error.message).not.toMatch(/make this PUBLIC/)
})
