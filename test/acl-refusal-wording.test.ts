import { expect, test } from "vitest"

import { client } from "./client.ts"
import { envCredential, world } from "./helpers.ts"

test("a Workspace Admin who cannot delete or edit a group credential a System Admin shared with individual people is not told they tried to share it", async () => {
  const { ctx, root, alice, bob, team } = world()
  const id = envCredential(
    ctx,
    root,
    `group:${team}`,
    "deploy",
    ["TOKEN"],
    [
      { kind: "user", id: alice.id },
      { kind: "user", id: bob.id },
    ],
  )
  const api = client(ctx, alice)

  const del = await api("DELETE", `/api/credentials/${id}`)
  expect(del.status).toBe(403)
  expect(((await del.json()) as { error: { message: string } }).error.message).not.toMatch(/can share this/)

  const edit = await api("PUT", `/api/credentials/${id}`, {
    name: "deploy",
    description: "only the description changes",
    confidentiality: "PRIVATE",
    acl: [
      { kind: "user", id: alice.id },
      { kind: "user", id: bob.id },
    ],
    env: [{ key: "TOKEN", value: null }],
  })
  expect(edit.status).toBe(403)
  expect(((await edit.json()) as { error: { message: string } }).error.message).not.toMatch(/can share this/)
})
