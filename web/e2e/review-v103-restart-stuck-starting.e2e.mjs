import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "rv3-stuck",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const created = await t.api(A, "POST", `/api/workspaces/${wid}/web-sites`, {
      name: "wrongport",
      subdomain: "wrongport",
      command: "node -e \"require('http').createServer((q,s)=>s.end('x')).listen(4000)\"",
      port: 3001,
      cwd: ".",
      visibility: "private",
      credentialIds: [],
      enabled: true,
    })
    assert(created.status === 200, `creating the app failed: ${JSON.stringify(created)}`)
    await A.goto(`${t.BASE}/w/${wid}/apps`)
    const panel = A.locator("#main").getByText("Web sandbox: Running.")
    await panel.waitFor({ state: "attached", timeout: 90000 })
    const row = A.locator("#main li", { has: A.getByRole("button", { name: "Actions for wrongport" }) })
    await A.waitForTimeout(5000)
    await row.getByText("Starting", { exact: true }).waitFor()
    const site = (await t.api(A, "GET", "/api/snapshot")).body.webSites.find((s) => s.name === "wrongport")
    const server = await t.api(A, "POST", `/api/web-sites/${site.id}/restart`)
    assert(server.status === 200, `the server should accept restarting the app: ${JSON.stringify(server)}`)
    await A.getByRole("button", { name: "Actions for wrongport" }).click()
    const item = A.getByRole("menuitem", { name: "Restart app" })
    await item.waitFor()
    const disabled = (await item.getAttribute("data-disabled")) !== null
    assert(
      !disabled,
      `an app whose process runs but never listens on its port (here it listens on 4000 instead of 3001) stays "Starting" for good, and "Restart app" is disabled for it, although the server restarts it (${JSON.stringify(server.body)}); after fixing the code, members have no way to restart it`,
    )
  },
  { model: false, vm: true, config: { web: { base_domain: "apps.test" } } },
)
