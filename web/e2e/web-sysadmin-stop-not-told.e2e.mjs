import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"

await run(
  "rv3-told",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const bob = await t.addUser(A, "bob")
    const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: true })
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team", ownerKind: "group", ownerId: gid })).body.id
    const B = await t.page()
    await t.login(B, "bob", USER_PW)
    const created = await t.api(B, "POST", `/api/workspaces/${wid}/web-sites`, {
      name: "dash",
      subdomain: "dash",
      command: "node -e \"require('http').createServer((q,s)=>s.end('hi')).listen(process.env.PORT)\"",
      port: 3000,
      cwd: ".",
      visibility: "private",
      credentialIds: [],
      enabled: true,
    })
    assert(created.status === 200, `creating the app failed: ${JSON.stringify(created)}`)

    await A.goto(`${t.BASE}/settings/admin/workspaces`)
    const stop = A.getByRole("button", { name: "Stop the web sandbox of team" })
    await stop.waitFor({ timeout: 60000 })
    const before = (await t.api(B, "GET", "/api/snapshot")).body.notifications.length
    await stop.click()
    const dialog = A.getByRole("alertdialog")
    await dialog.getByText("Its Workspace Admins are told that a System Admin stopped it.", { exact: false }).waitFor()
    await dialog.getByRole("button", { name: "Stop" }).click()
    await A.getByText("Web sandbox stopped", { exact: true }).waitFor()
    await A.waitForTimeout(2000)
    const after = (await t.api(B, "GET", "/api/snapshot")).body.notifications
    assert(
      after.length > before,
      `the Stop dialog tells a System Admin that the workspace's admins "are told that a System Admin stopped it", but bob (its Workspace Admin) got no notification: ${JSON.stringify(after.map((n) => n.eventType ?? n.event_type))}`,
    )
  },
  { model: false, vm: true, config: { web: { base_domain: "apps.test" } } },
)
