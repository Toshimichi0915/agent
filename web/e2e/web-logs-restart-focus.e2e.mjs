import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "rv4-logsfocus",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const app = "node -e \"require('http').createServer((q,s)=>s.end('x')).listen(Number(process.env.PORT))\""
    await t.api(A, "POST", `/api/workspaces/${wid}/web-sites`, {
      name: "dash",
      subdomain: "dash",
      command: app,
      port: 3000,
      cwd: ".",
      visibility: "private",
      credentialIds: [],
      enabled: true,
    })
    await A.goto(`${t.BASE}/w/${wid}/apps`)
    const row = A.locator("#main li", { has: A.getByRole("button", { name: "Actions for dash" }) })
    await row.getByText("Running", { exact: true }).waitFor({ timeout: 90000 })
    await A.getByRole("button", { name: "Logs of dash" }).click()
    const restart = A.getByRole("dialog").getByRole("button", { name: "Restart app" })
    await restart.focus()
    await A.keyboard.press("Enter")
    await A.getByText("dash restarted", { exact: true }).waitFor({ timeout: 20000 })
    await A.waitForTimeout(300)
    const focused = await A.evaluate(() =>
      document.activeElement?.tagName === "BUTTON" ? document.activeElement.textContent.trim() : document.activeElement?.tagName,
    )
    assert(
      focused === "Restart app",
      `after restarting an app from its Logs dialog with the keyboard, focus should stay on Restart app, not ${JSON.stringify(focused)}`,
    )
  },
  { model: false, vm: true, config: { web: { base_domain: "apps.test" } } },
)
