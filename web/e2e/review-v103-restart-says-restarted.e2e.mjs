import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "rv3-rst",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const created = await t.api(A, "POST", `/api/workspaces/${wid}/web-sites`, {
      name: "dash",
      subdomain: "dash",
      command: "echo broken >&2; exit 1",
      port: 3000,
      cwd: ".",
      visibility: "private",
      credentialIds: [],
      enabled: true,
    })
    assert(created.status === 200, `creating the app failed: ${JSON.stringify(created)}`)
    await A.goto(`${t.BASE}/w/${wid}/apps`)
    const row = A.locator("#main li", { has: A.getByRole("button", { name: "Actions for dash" }) })
    await row.getByText(/^(Keeps crashing|Restarting)$/).waitFor({ timeout: 90000 })
    await A.getByRole("button", { name: "Actions for dash" }).click()
    await A.getByRole("menuitem", { name: "Restart app" }).click()
    const outcome = await Promise.race([
      A.getByText("dash restarted", { exact: true })
        .waitFor({ timeout: 20000 })
        .then(() => "restarted"),
      A.getByRole("alert")
        .filter({ hasText: /dash|start|crash|exit/i })
        .first()
        .waitFor({ timeout: 20000 })
        .then(() => "error"),
    ]).catch(() => "nothing")
    const state = (await t.api(A, "GET", "/api/snapshot")).body.webSites.find((s) => s.name === "dash").process
    assert(
      !(outcome === "restarted" && state?.state !== "running"),
      `Restart app on an app whose command exits at once says "dash restarted", but the app is not running (process ${JSON.stringify(state)})`,
    )
  },
  { model: false, vm: true, config: { web: { base_domain: "apps.test" } } },
)
