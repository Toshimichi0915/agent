import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule } from "./seed.mjs"

await run("r23-spause", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => seedSchedule(db, { id: "sc_rep", workspaceId: wid, userId: me.id, name: "Weekly report" }))
  assert((await t.api(A, "PUT", "/api/admin/paused", { paused: true })).status === 200, "could not pause hortus")

  await A.goto(`${t.BASE}/w/${wid}/new`)
  await A.getByText(/hortus is paused/)
    .first()
    .waitFor()

  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  const card = A.locator("#main li", { has: A.getByRole("heading", { name: /Weekly report/ }) })
  await card.getByText("Next runs").waitFor()
  const page = (await A.locator("#main").innerText()).replace(/\s+/g, " ")
  assert(
    /paused/i.test(page),
    `hortus is paused (the new-session page says "hortus is paused by a System Admin"), and while it is paused no scheduled run starts: the scheduler skips its tick, records no "Skipped" note, and fires the overdue run once on resume. The Schedules page says nothing about it — the schedule is shown as on, with its next runs listed as if they will happen: ${JSON.stringify(page.slice(0, 600))}`,
  )
})
