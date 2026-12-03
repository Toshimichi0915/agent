import { run, assert, ADMIN_PW } from "./lib.mjs"

await run("u3-rtblank", 7540, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByLabel("Name").fill("Report")
  await dialog.getByLabel("What each run should do").fill("Write the report.")
  await dialog.getByLabel("Time limit per run (minutes)").fill("")
  const create = dialog.getByRole("button", { name: "Create schedule" })
  if (await create.isEnabled()) {
    await create.click()
    await A.waitForTimeout(1000)
  }
  const saved = (await t.api(A, "GET", "/api/snapshot")).body.schedules
  assert(
    saved.length === 0,
    `with the "Time limit per run (minutes)" field left empty the form still saves, and the schedule gets a limit of ${saved[0]?.maxRuntimeMin} minute(s) without saying so; every run would be stopped after one minute`,
  )
})
