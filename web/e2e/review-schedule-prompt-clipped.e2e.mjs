import { run, assert, ADMIN_PW, USER_PW } from "./lib.mjs"
import { seedSchedule } from "./seed.mjs"

const PROMPT = "Check every service for outdated dependencies.\n\nFor each one:\n1. List the package, the current version and the latest version.\n2. Note whether the update is a major version.\n3. Link the changelog.\n\nWrite the result to reports/dependencies.md and do not open pull requests."

await run("r12-clip", 8018, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const admin = (await t.api(A, "GET", "/api/snapshot")).body.me
  const bob = await t.addUser(A, "bob")
  const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
  await t.api(A, "PUT", `/api/groups/${gid}/members/${admin.id}`, { isAdmin: true })
  await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: false })
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team", ownerKind: "group", ownerId: gid })).body.id
  t.db((db) => seedSchedule(db, { id: "sc_deps", workspaceId: wid, userId: admin.id, name: "Dependency report", prompt: PROMPT }))

  const B = await t.page()
  await t.login(B, "bob", USER_PW)
  await B.goto(`${t.BASE}/w/${wid}/schedules`)
  const card = B.locator("li", { has: B.getByRole("heading", { name: "Dependency report" }) })
  const prompt = card.locator("p", { hasText: "Check every service" })
  await prompt.waitFor()
  const clipped = await prompt.evaluate((el) => el.scrollHeight > el.clientHeight + 1)
  const expanders = await card.getByRole("button", { name: /show|more|full|expand/i }).count()
  assert(
    !clipped || expanders > 0,
    `a member (who has no Edit) can only read the first three lines of what each run of "Dependency report" is told to do; the rest ("…do not open pull requests.") is cut off and there is no way to expand it`,
  )
})
