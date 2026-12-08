import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule } from "./seed.mjs"

await run("r5-zone-label", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const winter = new Date().getUTCMonth() < 2 || new Date().getUTCMonth() > 10
  const dtstart = winter ? "2026-07-06T09:00:00" : "2026-01-05T09:00:00"
  const stale = winter ? "EDT" : "EST"
  t.db((db) =>
    seedSchedule(db, {
      id: "sch_ny",
      workspaceId: wid,
      userId: me.id,
      name: "Standup notes",
      rrule: "FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0",
      dtstart,
      tzid: "America/New_York",
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  const card = A.getByRole("listitem").filter({ hasText: "Standup notes" })
  await card.getByText(/every week on monday/i).waitFor()
  const line = await card.getByText(/every week on monday/i).innerText()
  assert(
    !line.includes(stale),
    `a schedule in America/New_York that was created in the other half of the year is described as “${line}”: the zone abbreviation comes from the start date, not from when the runs happen, so the upcoming 9 AM runs are labelled ${stale}, an hour off from the clock they actually follow`,
  )
})
