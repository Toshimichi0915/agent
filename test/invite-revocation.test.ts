import { expect, test } from "vitest"

import { createInvite, setUserDisabled } from "../src/daemon/core/users.ts"
import { client } from "./client.ts"
import { addUser, testContext } from "./helpers.ts"

test("System Admin invites issued by an admin who is later disabled can no longer mint a System Admin", async () => {
  const ctx = testContext()
  const root = addUser(ctx, "root", "system_admin")
  const rogue = addUser(ctx, "rogue", "system_admin")
  const invite = createInvite(ctx, rogue, { role: "system_admin", days: 30 })
  setUserDisabled(ctx, root, rogue.id, true)
  const res = await client(ctx)("POST", "/api/auth/enroll", { code: invite.code, username: "rogue2", password: "correct horse battery" })
  expect(res.status).not.toBe(200)
  expect(ctx.db.get("SELECT 1 FROM users WHERE username = 'rogue2' AND role = 'system_admin'")).toBeUndefined()
})
