import { expect, test } from "vitest"

import { setGroupMember } from "../src/daemon/core/groups.ts"
import { createCredential, setResourceEnabled } from "../src/daemon/core/resources.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("a member who is not on a credential's access list does not read its values just because it is still turned on", async () => {
  const { ctx, root, alice, bob, carol, team, teamWs } = world()
  const id = createCredential(ctx, root, {
    scope: "global",
    kind: "env",
    name: "db",
    description: "",
    confidentiality: "PRIVATE",
    acl: [
      { kind: "user", id: alice.id },
      { kind: "user", id: bob.id },
    ],
    targetDomains: [],
    env: [{ key: "PGHOST", value: "billing-db.internal.example", secret: false }],
  })
  setResourceEnabled(ctx, alice, teamWs, "credential", id, true)
  setGroupMember(ctx, root, team, carol.id, false)

  const snapshot = await client(ctx, carol).json<Snapshot>("GET", "/api/snapshot")
  expect(JSON.stringify(snapshot)).not.toContain("billing-db.internal.example")
})
