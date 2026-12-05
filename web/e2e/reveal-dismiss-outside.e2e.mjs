import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("reveal-dismiss-outside", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await t.addUser(A, "alice")
  await A.goto(`${t.BASE}/settings/admin/users`)
  await A.getByRole("button", { name: "Actions for alice" }).click()
  await A.getByRole("menuitem", { name: "Reset password" }).click()
  await A.getByRole("alertdialog").getByRole("button", { name: "Reset password" }).click()
  await A.getByRole("heading", { name: "Temporary password" }).waitFor()
  await A.mouse.click(8, 450)
  await A.waitForTimeout(400)
  const still = await A.getByRole("heading", { name: "Temporary password" }).isVisible()
  assert(
    still,
    "a stray click on the backdrop dismissed the one-time 'Temporary password' dialog; the password is gone for good (alice's sessions were already ended), so the admin has to reset again",
  )
})
