import { readFileSync, writeFileSync } from "node:fs"

import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"

await run(
  "web-settings",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const admin = (await t.api(A, "GET", "/api/snapshot")).body.me
    const bob = await t.addUser(A, "bob")
    const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${gid}/members/${admin.id}`, { isAdmin: true })
    await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: false })
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team", ownerKind: "group", ownerId: gid })).body.id
    const created = await t.api(A, "POST", `/api/workspaces/${wid}/web-sites`, {
      name: "dash",
      subdomain: "dash",
      command: "npm start",
      port: 3000,
      cwd: ".",
      visibility: "private",
      credentialIds: [],
      enabled: true,
    })
    assert(created.status === 200, `creating an app failed: ${JSON.stringify(created)}`)
    const main = (page) => page.locator("#main")
    const internal = (page) => page.getByRole("switch", { name: "Let web apps reach internal networks" })

    await A.goto(`${t.BASE}/settings/workspace/${wid}/web`)
    await main(A).getByRole("heading", { name: "Web apps", level: 1 }).waitFor()
    await main(A).getByRole("button", { name: "Actions for dash" }).waitFor()
    await main(A)
      .getByRole("heading", { name: /Web sandbox/ })
      .waitFor()
    assert(await internal(A).isEnabled(), "a System Admin should be able to let web apps reach internal networks")
    await internal(A).click()
    await A.getByText("Web apps can now reach internal networks", { exact: true }).waitFor()
    const workspace = (await t.api(A, "GET", "/api/snapshot")).body.workspaces.find((w) => w.id === wid)
    assert(workspace.webAllowInternalEgress === true, "the internal network setting was not saved")
    await main(A).getByRole("link", { name: "Open Web apps" }).click()
    await main(A).getByText("Apps can reach the public internet and the internal networks this workspace is allowed to reach.", { exact: false }).waitFor()

    const B = await t.page()
    await t.login(B, "bob", USER_PW)
    await B.goto(`${t.BASE}/settings/workspace/${wid}/web`)
    await main(B).getByRole("button", { name: "Actions for dash" }).waitFor()
    assert(await internal(B).isDisabled(), "only a System Admin should be able to change internal network access")
    await main(B)
      .getByText(/^Set by a System Admin\./)
      .waitFor()
    assert((await main(B).getByRole("button", { name: "New web app" }).count()) === 0, "a member should not be offered to add apps")
    assert(
      (await main(B)
        .getByRole("button", { name: /^(Start|Stop|Restart)$/ })
        .count()) === 0,
      "a member should not control the web sandbox",
    )

    await A.goto(`${t.BASE}/settings/admin/workspaces`)
    const wsRow = main(A).locator("tr", { has: A.getByRole("link", { name: "team" }) })
    await wsRow.getByText("Web apps reach internal network").waitFor()
    const sandboxes = main(A).locator("section", { has: A.getByRole("heading", { name: "Web sandboxes" }) })
    await sandboxes.getByRole("link", { name: "team" }).waitFor()
    await sandboxes.getByText("Stopped", { exact: true }).waitFor({ timeout: 20000 })
    await A.getByRole("button", { name: "Actions for team" }).click()
    await A.getByRole("menuitem", { name: "Web apps" }).click()
    await A.waitForURL(`${t.BASE}/settings/workspace/${wid}/web`)

    await t.stopDaemon()
    const config = JSON.parse(readFileSync(`${t.HOME}/hortusd.json`, "utf8"))
    delete config.web
    writeFileSync(`${t.HOME}/hortusd.json`, JSON.stringify(config))
    await t.startDaemon()

    await A.goto(`${t.BASE}/w/${wid}/apps`)
    await main(A).getByText("Web hosting is turned off on this hortus server").waitFor()
    await main(A).getByText("To turn it on, set web.base_domain in hortusd.json and restart hortusd.").waitFor()
    const dash = main(A).locator("li", { has: A.getByRole("button", { name: "Actions for dash" }) })
    await dash.getByText("Web hosting off", { exact: true }).waitFor()
    assert((await main(A).getByRole("button", { name: "New web app" }).count()) === 0, "apps can't be added while web hosting is off")
    await A.getByRole("button", { name: "Actions for dash" }).click()
    assert((await A.getByRole("menuitem", { name: "Edit" }).count()) === 0, "apps can't be edited while web hosting is off")
    await A.getByRole("menuitem", { name: "Turn off" }).click()
    await A.getByRole("alertdialog").getByRole("button", { name: "Turn off" }).click()
    await dash.getByText("Off", { exact: true }).waitFor()
    await A.getByRole("button", { name: "Actions for dash" }).click()
    assert((await A.getByRole("menuitem", { name: "Turn on" }).count()) === 0, "apps can't be turned on while web hosting is off")
    await A.getByRole("menuitem", { name: "Delete" }).click()
    await A.getByRole("alertdialog").getByRole("button", { name: "Delete app" }).click()
    await main(A).getByText("No web apps yet").waitFor()
    await A.getByRole("link", { name: "Web apps" }).waitFor({ state: "detached" })

    await B.goto(`${t.BASE}/settings/workspace/${wid}/web`)
    await main(B).getByText("Ask a System Admin if you need it.", { exact: false }).waitFor()
  },
  { model: false, vm: false, config: { web: { base_domain: "apps.test" } } },
)
