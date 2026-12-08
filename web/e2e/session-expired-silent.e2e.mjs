import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-expired", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/files?tab=uploads`)
  await A.getByRole("tab", { name: /Uploads/, selected: true }).waitFor()
  const B = await t.page()
  await t.login(B, "admin", ADMIN_PW)
  await t.api(B, "POST", "/api/me/console-sessions/revoke-others")
  await A.waitForURL((u) => u.pathname === "/login", { timeout: 10000 })
  const explained = await A.getByText(/signed out|session (has )?(expired|ended)|sign in again/i).count()
  await A.getByLabel("Username").fill("admin")
  await A.getByLabel("Password").fill(ADMIN_PW)
  await A.getByRole("button", { name: "Sign in", exact: true }).click()
  await A.waitForURL((u) => u.pathname !== "/login")
  const back = new URL(A.url())
  const problems = []
  if (!explained)
    problems.push(
      "when the Console session ends (signed out from another browser, password reset, account disabled), the page jumps to the sign-in form with no message saying why",
    )
  if (back.search !== "?tab=uploads")
    problems.push(
      `after signing in again you return to ${back.pathname}${back.search} instead of ${back.pathname}?tab=uploads: the query string (tab) is dropped from the return address`,
    )
  assert(problems.length === 0, problems.join("; "))
})
