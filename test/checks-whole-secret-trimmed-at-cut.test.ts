import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { createCredential } from "../src/daemon/core/resources.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { addCheck, fakeCheckVms, linked, run } from "./check-helpers.ts"
import { world } from "./helpers.ts"

function tokenCredential(ctx: Ctx, alice: UserRow, workspaceId: string, name: string, key: string, value: string): string {
  const id = createCredential(ctx, alice, {
    scope: `user:${alice.id}`,
    kind: "env",
    name,
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [{ key, value, secret: true }],
  })
  return linked(ctx, alice, workspaceId, id)
}

const endingAtCut = (variable: string, length: number) =>
  `head -c ${4096 - length} /dev/zero | tr '\\0' a; printf '%s' "$${variable}"; head -c 20000 /dev/zero | tr '\\0' b`

test("a credential that ends exactly at the 4 KB output cut stays hidden when its last letter is the first letter of its own base64 form", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const secret = "Zq7Kp2Lm9WvX4tRW"
  expect(Buffer.from(secret).toString("base64").startsWith("W")).toBe(true)
  const token = tokenCredential(ctx, alice, aliceWs, "api", "TOKEN", secret)
  const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: endingAtCut("TOKEN", secret.length), check_credential_ids: JSON.stringify([token]) }))
  expect(result.output).toContain("[truncated")
  expect(result.output).not.toContain(secret.slice(0, -1))
})

test("a credential that ends exactly at the 4 KB output cut stays hidden when another credential starts with its last letters", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const secret = "Hk3Pq9Rt7Lx2Vb8N"
  const other = tokenCredential(ctx, alice, aliceWs, "other", "OTHER", "NmY4oQ2wE6sZ1uJc")
  const token = tokenCredential(ctx, alice, aliceWs, "api", "TOKEN", secret)
  const result = await run(
    ctx,
    addCheck(ctx, aliceWs, { check_command: endingAtCut("TOKEN", secret.length), check_credential_ids: JSON.stringify([token, other]) }),
  )
  expect(result.output).toContain("[truncated")
  expect(result.output).not.toContain(secret.slice(0, -1))
})

test("a credential that starts exactly at the 12 KB tail cut stays hidden when another credential ends with its first letters", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const secret = "Hk3Pq9Rt7Lx2Vb8N"
  const other = tokenCredential(ctx, alice, aliceWs, "other", "OTHER", "NmY4oQ2wE6sZ1uJH")
  const token = tokenCredential(ctx, alice, aliceWs, "api", "TOKEN", secret)
  const command = `head -c 20000 /dev/zero | tr '\\0' a; printf '%s' "$TOKEN"; head -c ${12 * 1024 - secret.length} /dev/zero | tr '\\0' b`
  const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: command, check_credential_ids: JSON.stringify([token, other]) }))
  expect(result.output).toContain("[truncated")
  expect(result.output).not.toContain(secret.slice(1))
})
