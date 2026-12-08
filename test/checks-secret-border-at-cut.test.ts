import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { createCredential } from "../src/daemon/core/resources.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { addCheck, fakeCheckVms, linked, run } from "./check-helpers.ts"
import { world } from "./helpers.ts"

const secret = "Zq7Kp2Lm9WvX4tRZ"

function tokenCredential(ctx: Ctx, alice: UserRow, workspaceId: string): string {
  const id = createCredential(ctx, alice, {
    scope: `user:${alice.id}`,
    kind: "env",
    name: "api",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [{ key: "TOKEN", value: secret, secret: true }],
  })
  return linked(ctx, alice, workspaceId, id)
}

test("a credential that starts and ends with the same letter is hidden when it ends exactly at the 4 KB output cut", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const token = tokenCredential(ctx, alice, aliceWs)
  const command = `head -c ${4096 - secret.length} /dev/zero | tr '\\0' a; printf '%s' "$TOKEN"; head -c 20000 /dev/zero | tr '\\0' b`
  const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: command, check_credential_ids: JSON.stringify([token]) }))
  expect(result.outcome).toBe("ok")
  expect(result.output).toContain("[truncated")
  expect(result.output).not.toContain(secret.slice(0, -1))
})

test("a credential that starts and ends with the same letter is hidden when it starts exactly at the 12 KB tail cut", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const token = tokenCredential(ctx, alice, aliceWs)
  const command = `head -c 20000 /dev/zero | tr '\\0' a; printf '%s' "$TOKEN"; head -c ${12 * 1024 - secret.length} /dev/zero | tr '\\0' b`
  const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: command, check_credential_ids: JSON.stringify([token]) }))
  expect(result.outcome).toBe("ok")
  expect(result.output).toContain("[truncated")
  expect(result.output).not.toContain(secret.slice(1))
})
