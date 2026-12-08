import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rc-min-start", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const created = await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, {
    name: "Health",
    mode: "script",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=MINUTELY;INTERVAL=10",
    dtstart: "2026-01-01T09:05:00",
    tzid: "UTC",
    checkKind: "http",
    checkConfig: { url: "http://site.invalid/health", method: "GET", expectStatus: [200, 299] },
  })
  assert(created.status < 300, `could not seed the schedule: ${JSON.stringify(created.body)}`)
  const before = (await t.api(A, "GET", "/api/snapshot")).body.schedules[0]
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "Actions for Health" }).click()
  await A.getByRole("menuitem", { name: "Edit" }).click()
  const dialog = A.getByRole("dialog")
  assert((await dialog.getByLabel("Repeats").inputValue()) === "minutes", "the rule should open as Every few minutes")
  await dialog.getByLabel("Name").fill("Health check")
  await dialog.getByRole("button", { name: "Save changes" }).click()
  await dialog.waitFor({ state: "hidden" })
  const after = (await t.api(A, "GET", "/api/snapshot")).body.schedules[0]
  assert(
    after.dtstart === before.dtstart,
    `renaming a schedule that checks every 10 minutes from 09:05 moved its start from ${before.dtstart} to ${after.dtstart}, so it now checks at :00, :10, … instead of :05, :15, …`,
  )
})
