import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("invite-role-sticky", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await A.goto(`${t.BASE}/settings/admin/invites`)
  await A.getByRole("button", { name: "New invite" }).click()
  await A.getByRole("dialog").getByLabel("System Admin").check()
  await A.getByRole("dialog").getByRole("button", { name: "Create invite" }).click()
  await A.getByRole("heading", { name: "Invite code created" }).waitFor()
  await A.getByRole("dialog").getByRole("button", { name: "Done" }).click()
  await A.getByRole("dialog").waitFor({ state: "hidden" })
  await A.getByRole("button", { name: "New invite" }).click()
  const d = A.getByRole("dialog")
  await d.getByLabel("Member").waitFor()
  const memberChecked = await d.getByLabel("Member").isChecked()
  assert(
    memberChecked,
    "after creating a System Admin invite, the next 'New invite' dialog still has 'System Admin' preselected; one extra click on Create mints another System Admin invite",
  )
})
