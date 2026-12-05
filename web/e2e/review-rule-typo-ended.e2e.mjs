import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r11-rule", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByLabel("Repeats").selectOption("custom")
  const preview = dialog.getByRole("status")
  await dialog.getByLabel("Rule").fill("FREQ=WEEKLY;BYDAY=MO")
  await preview.getByText(/Every week on Monday/).waitFor()
  await dialog.getByLabel("Rule").fill("FREQ=WEEKLY;BYDAY=MON")
  await A.waitForTimeout(300)
  const text = await preview.innerText()
  assert(
    !/has ended/.test(text),
    `a mistyped rule (BYDAY=MON) is reported as one that has ended, which sends the user looking at the start date instead of the typo; the preview says: "${text}"`,
  )
})
