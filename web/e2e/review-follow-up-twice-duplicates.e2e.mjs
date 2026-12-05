import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

await run("r25-fu2", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "fu", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    seedSchedule(db, { id: "sc_dep", workspaceId: wid, userId: me.id, name: "Dependency report" })
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      title: "Dependency report",
      status: "done",
      is_scheduled: 1,
      schedule_id: "sc_dep",
      schedule_prompt: "List outdated dependencies.",
      closed: new Date().toISOString(),
      events: [["plan", "assistant_msg", { text: "Two dependencies are outdated." }]],
    })
  })
  const main = A.locator("#main")
  await A.goto(`${t.BASE}/w/${wid}/s/s_run`)
  await main.getByRole("button", { name: "Follow up" }).click()
  await main.getByRole("heading", { level: 1, name: "Follow-up: Dependency report" }).waitFor()
  await main.getByLabel("Message to hortus").fill("Which two?")
  await main.getByLabel("Message to hortus").press("Enter")
  await main.getByText("Which two?").first().waitFor()

  await main.getByRole("link", { name: "scheduled run" }).click()
  await A.waitForURL(/\/s\/s_run$/)
  await main.getByText("This scheduled run finished.").waitFor()
  const bar = (await main.getByText("This scheduled run finished.").locator("xpath=..").innerText()).replace(/\s+/g, " ")
  await main.getByRole("button", { name: "Follow up" }).click()
  await A.waitForURL((url) => !url.pathname.endsWith("s_run"))
  await main.getByRole("heading", { level: 1, name: "Follow-up: Dependency report" }).waitFor()
  const followUps = (await t.api(A, "GET", "/api/snapshot")).body.sessions.filter((s) => s.title === "Follow-up: Dependency report")
  const sidebar = await A.getByRole("navigation", { name: /Sessions in/ })
    .getByRole("link", { name: /Follow-up: Dependency report/ })
    .count()

  assert(
    followUps.length === 1,
    `back on the run that was already followed up, the page still only says "${bar}" and offers "Follow up" with no word of the existing follow-up or of what the button does; pressing it again starts another empty session, so there are now ${followUps.length} sessions called "Follow-up: Dependency report" (${sidebar} identical rows in the sidebar) and the one with the conversation is no longer the one the person lands in`,
  )
})
