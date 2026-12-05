import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("self-demote-no-confirm", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await t.addUser(A, "root2", "system_admin")
  await A.goto(`${t.BASE}/settings/admin/users`)
  await A.getByRole("button", { name: "Actions for admin" }).click()
  await A.getByRole("menuitem", { name: "Remove System Admin role" }).click()
  const asked = await A.getByRole("alertdialog")
    .waitFor({ timeout: 2000 })
    .then(
      () => true,
      () => false,
    )
  const role = (await t.api(A, "GET", "/api/snapshot")).body.me.role
  assert(
    asked,
    `"Remove System Admin role" on your own account applied immediately with no confirmation (role is now ${role}, the admin pages are gone, and only another System Admin can undo it)`,
  )
  await A.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click()
  await A.getByRole("alertdialog").waitFor({ state: "hidden" })
  await A.waitForTimeout(300)
  const focused = await A.evaluate(() => document.activeElement?.getAttribute("aria-label"))
  assert(focused === "Actions for admin", `after cancelling a confirmation opened from a row menu, focus is on "${focused}" instead of the menu button`)
})
