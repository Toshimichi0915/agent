import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-revealfocus", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await A.goto(`${t.BASE}/settings/admin/invites`)
  await A.getByRole("button", { name: "New invite" }).click()
  await A.getByRole("button", { name: "Create invite" }).click()
  await A.getByRole("dialog", { name: "Invite code created" }).waitFor()
  await A.getByRole("button", { name: "Done" }).click()
  await A.getByRole("dialog").waitFor({ state: "hidden" })
  await A.waitForTimeout(300)
  const focused = await A.evaluate(() => document.activeElement?.tagName)
  assert(
    focused !== "BODY",
    'after "Done" on the one-time code dialog (invite code, temporary password, push token), focus is lost to <body> instead of returning to the button that started the flow',
  )
})
