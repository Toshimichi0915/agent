import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("u2-numfld", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  const retype = async (field, digit) => {
    await field.click()
    await A.keyboard.press("End")
    await A.keyboard.press("Backspace")
    await A.keyboard.type(digit)
    return field.inputValue()
  }
  const interval = await retype(dialog.getByLabel("Every (days)"), "3")
  await dialog.getByLabel("Repeats").selectOption("monthly")
  const day = await retype(dialog.getByLabel("Day of the month"), "5")
  assert(
    interval === "3" && day === "5",
    `deleting the "1" in a schedule number field and typing a new digit gives "${interval}" for "Every (days)" and "${day}" for "Day of the month" instead of 3 and 5: the field refills itself with 1 as soon as it is empty`,
  )
})
