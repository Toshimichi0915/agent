import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("u2-lastday", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByLabel("Repeats").selectOption("weekly")
  const monday = dialog.getByRole("checkbox", { name: "Monday" })
  assert(await monday.isChecked(), "Monday should be preselected")
  await monday.focus()
  await A.keyboard.press("Space")
  const explained = await dialog.getByText(/at least one day/i).count()
  assert(
    !(await monday.isChecked()) || explained > 0,
    "unticking the only selected weekday does nothing and says nothing: the checkbox stays ticked with no explanation that at least one day is needed",
  )
})
