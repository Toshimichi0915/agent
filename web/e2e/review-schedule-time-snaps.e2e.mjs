import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("u2-timefld", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  const at = A.getByRole("dialog").getByLabel("At", { exact: true })
  await at.focus()
  await A.keyboard.type("1130AM")
  assert((await at.inputValue()) === "11:30", "could not type a time")
  await at.focus()
  await A.keyboard.press("ArrowLeft")
  await A.keyboard.press("ArrowLeft")
  await A.keyboard.press("Backspace")
  await A.keyboard.type("10")
  const value = await at.inputValue()
  assert(
    value === "10:30",
    `clearing the hour of "At" and typing 10 leaves "${value}" (a plain time field gives 10:30): the field jumps back to 09:00 the moment a part of it is empty, and what the user types next is lost`,
  )
})
