import { expect, test } from "vitest"

import { createCredential } from "../src/daemon/core/resources.ts"
import { addCheck, fakeCheckVms, linked, run } from "./check-helpers.ts"
import { world } from "./helpers.ts"

test("a credential that contains another credential is not shown in part when the output cut splits it", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const password = "S3cretPassw0rd-xyz"
  const url = `postgres://app:${password}@db.internal:5432/prod-QWERTY123`
  const id = createCredential(ctx, alice, {
    scope: `user:${alice.id}`,
    kind: "env",
    name: "db",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [
      { key: "DB_PASSWORD", value: password, secret: true },
      { key: "DATABASE_URL", value: url, secret: true },
    ],
  })
  const db = linked(ctx, alice, aliceWs, id)
  const afterPassword = url.indexOf(password) + password.length + 3
  const tailStart = url.length - 5
  const command = [
    `head -c ${4096 - afterPassword} /dev/zero | tr '\\0' a`,
    `printf '%s' "$DATABASE_URL"`,
    `head -c 30000 /dev/zero | tr '\\0' b`,
    `printf '%s' "$DATABASE_URL"`,
    `head -c ${12 * 1024 - tailStart} /dev/zero | tr '\\0' c`,
  ].join("; ")
  const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: command, check_credential_ids: JSON.stringify([db]) }))
  expect(result.outcome).toBe("ok")
  expect(result.output).toContain("[truncated")
  expect(result.output).not.toContain("postgres://app:")
  expect(result.output).not.toContain("prod-QWERTY123")
})
