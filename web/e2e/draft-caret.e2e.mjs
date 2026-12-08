import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u2-caret", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    for (const id of ["s_a", "s_b"])
      seedSession(db, { id, workspaceId: wid, userId: me.id, events: [["plan", "user_msg", { text: `Task ${id}`, userId: me.id, attachmentIds: [] }]] })
  })
  const composer = A.getByLabel("Message to hortus")
  const sidebar = A.getByRole("navigation", { name: /Sessions in/ })
  const open = async (id) => {
    await sidebar.getByRole("link", { name: new RegExp(id) }).click()
    await A.getByText(`Task ${id}`).first().waitFor()
  }
  const problems = []

  await A.goto(`${t.BASE}/w/${wid}/s/s_a`)
  await composer.click()
  await A.keyboard.type("Please check the logs")
  await open("s_b")
  await open("s_a")
  await A.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Message to hortus")
  await A.keyboard.type(" and the config.")
  const session = await composer.inputValue()
  if (session !== "Please check the logs and the config.")
    problems.push(
      `session composer: back on a session with a draft, the composer is focused with the caret at the start, so typing on goes in front of the draft: "${session}"`,
    )

  await A.getByRole("link", { name: /New session/ })
    .first()
    .click()
  await A.getByRole("heading", { name: "What should hortus work on?" }).waitFor()
  await composer.click()
  await A.keyboard.type("Write a report")
  await A.getByRole("link", { name: "Schedules" }).click()
  await A.waitForURL(/schedules/)
  await A.getByRole("link", { name: /New session/ })
    .first()
    .click()
  await A.getByRole("heading", { name: "What should hortus work on?" }).waitFor()
  await A.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Message to hortus")
  await A.keyboard.type(" about sales.")
  const fresh = await composer.inputValue()
  if (fresh !== "Write a report about sales.") problems.push(`new-session composer: same, got "${fresh}"`)
  assert(problems.length === 0, problems.join("; "))
})
