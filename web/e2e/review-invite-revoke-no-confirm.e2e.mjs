import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-invrevoke", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await t.api(A, "POST", "/api/invites", { role: "member", days: 7 })
  await A.goto(`${t.BASE}/settings/admin/invites`)
  await A.getByRole("button", { name: "Revoke" }).click()
  const asked = await A.getByRole("alertdialog")
    .waitFor({ timeout: 1500 })
    .then(
      () => true,
      () => false,
    )
  const left = (await t.api(A, "GET", "/api/snapshot")).body.enrollCodes.length
  assert(
    asked,
    `"Revoke" on an outstanding invite deletes it immediately with no confirmation and no undo (${left} invites left); the code that was already sent to someone stops working`,
  )
})
