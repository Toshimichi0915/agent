import { run, assert, ADMIN_PW } from "./lib.mjs"

await run("u2-schtxt", 7596, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByRole("radio", { name: /Plan/ }).waitFor()
  assert(await dialog.getByRole("radio", { name: /Plan/ }).isChecked(), "Plan should be the default")
  const text = await dialog.innerText()
  assert(
    !/nobody is asked to approve anything/.test(text),
    'the New schedule form says "Runs work on their own: nobody is asked to approve anything" while Plan is selected, but a Plan-mode run ends by submitting a plan that waits for a person to approve it (the server\'s own request_schedule description says so)',
  )
})
