import { expect, test } from "vitest"

import { createGroup } from "../src/daemon/core/groups.ts"
import { startLoginVm } from "../src/daemon/core/loginvm.ts"
import { createCredential, updateCredential } from "../src/daemon/core/resources.ts"
import { world } from "./helpers.ts"

const BASE = { name: "portal", description: "", targetDomains: ["example.com"], confidentiality: "PRIVATE" as const }

test("a refresh browser is torn down when an access-list change takes away its starter's right to refresh the credential", () => {
  const { ctx, root, alice, team } = world()
  const cred = createCredential(ctx, alice, {
    ...BASE,
    scope: `group:${team}`,
    kind: "storage_state",
    storageState: { cookies: [], origins: [] },
    acl: [{ kind: "group", id: team }],
  })
  let destroyed = false
  startLoginVm(ctx, alice, { targetScope: `group:${team}`, targetCredentialId: cred, workspaceId: null }, () => ({ destroy: () => (destroyed = true) }))

  const auditors = createGroup(ctx, root, "auditors")
  updateCredential(ctx, root, cred, {
    ...BASE,
    acl: [
      { kind: "group", id: team },
      { kind: "group", id: auditors },
    ],
  })

  expect(destroyed).toBe(true)
})
