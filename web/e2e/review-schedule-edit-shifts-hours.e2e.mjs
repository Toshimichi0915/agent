import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("u2-hshift", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const body = {
    name: "Two-hourly",
    prompt: "Check the queue.",
    mode: "plan",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=HOURLY;INTERVAL=2;BYMINUTE=15",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
  }
  assert((await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, body)).status === 200, "could not create the schedule")
  const hours = async () => (await t.api(A, "GET", "/api/snapshot")).body.schedules[0].upcoming.map((iso) => new Date(iso).getUTCHours())
  const before = await hours()
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "Actions for Two-hourly" }).click()
  await A.getByRole("menuitem", { name: "Edit" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByLabel("Name").fill("Two-hourly queue check")
  await dialog.getByRole("button", { name: "Save changes" }).click()
  await dialog.waitFor({ state: "hidden" })
  const after = await hours()
  assert(
    JSON.stringify(before) === JSON.stringify(after),
    `only the name was changed, but saving moved every run of the "every 2 hours at minute 15" schedule: hours (UTC) before ${before.join(",")}, after ${after.join(",")}. The hourly preset rewrites the start time to 00:15`,
  )
})
