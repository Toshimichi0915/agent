import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "rv3-start",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const bob = await t.addUser(A, "bob")
    const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: true })
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team", ownerKind: "group", ownerId: gid })).body.id

    await A.goto(`${t.BASE}/settings/workspace/${wid}/web`)
    const panel = A.locator("#main div", { has: A.getByRole("heading", { name: /Web sandbox/ }) }).last()
    await panel.waitFor()
    const start = A.getByRole("button", { name: "Start the web sandbox of team" })
    if ((await start.count()) === 0 || (await start.isDisabled())) return
    const res = A.waitForResponse((r) => r.url().endsWith(`/api/workspaces/${wid}/web-sandbox/start`))
    await start.click()
    const r = await res
    const body = await r.json().catch(() => ({}))
    assert(
      r.ok(),
      `a System Admin who isn't a member is offered an enabled "Start" for a workspace with no app turned on, and the server refuses it with ${r.status()}: ${JSON.stringify(body)}`,
    )
  },
  { model: false, vm: false, config: { web: { base_domain: "apps.test" } } },
)
