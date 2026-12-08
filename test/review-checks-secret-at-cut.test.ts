import { expect, test } from "vitest"

import { addCheck, fakeCheckVms, linked, run } from "./check-helpers.ts"
import { envCredential, world } from "./helpers.ts"

test("a credential printed across the 4 KB output cut is not shown in part", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api"))
  const secret = "api-TOKEN-secret-value"
  const command = `head -c ${4096 - 15} /dev/zero | tr '\\0' a; printf '%s' "$TOKEN"; head -c 20000 /dev/zero | tr '\\0' b`
  const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: command, check_credential_ids: JSON.stringify([token]) }))
  expect(result.outcome).toBe("ok")
  expect(result.output).not.toContain(secret.slice(0, 15))
})
