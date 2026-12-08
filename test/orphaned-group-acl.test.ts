import { expect, test } from "vitest"

import { client } from "./client.ts"
import { addGroup, world } from "./helpers.ts"

test("a Workspace Admin can still delete their group's credential after the group it was shared with is deleted", async () => {
  const { ctx, root, alice, team } = world()
  const helpers = addGroup(ctx, "helpers", [{ user: alice, admin: true }])
  const asAlice = client(ctx, alice)
  const { id } = await asAlice.json<{ id: string }>("POST", "/api/credentials", {
    scope: `group:${team}`,
    kind: "env",
    name: "deploy",
    confidentiality: "PRIVATE",
    acl: [{ kind: "group", id: helpers }],
    env: [{ key: "TOKEN", value: "secret-value" }],
  })
  // `helpers` owns nothing, so a System Admin may delete it; the credential's access list becomes empty.
  expect((await client(ctx, root)("DELETE", `/api/groups/${helpers}`)).status).toBe(200)

  // alice is still a live Workspace Admin of `team`, which owns the credential (spec: group:<G> PRIVATE entries are
  // editable/deletable by any active Workspace Admin of G). An empty access list names no group she doesn't administer.
  const res = await asAlice("DELETE", `/api/credentials/${id}`)
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200)
})
