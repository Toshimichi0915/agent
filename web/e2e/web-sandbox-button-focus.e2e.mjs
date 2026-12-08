import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "rv3-btnfocus",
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
    const stop = A.getByRole("button", { name: "Stop", exact: true })
    await A.getByRole("button", { name: "Restart", exact: true }).and(A.locator(":enabled")).waitFor({ timeout: 90000 })
    await stop.focus()
    await A.keyboard.press("Enter")
    await A.getByRole("alertdialog").getByRole("button", { name: "Stop" }).click()
    const start = A.getByRole("button", { name: "Start", exact: true })
    await start.and(A.locator(":enabled")).waitFor({ timeout: 30000 })
    await A.waitForTimeout(300)
    const focused = () =>
      A.evaluate(() => (document.activeElement?.tagName === "BUTTON" ? document.activeElement.textContent.trim() : document.activeElement?.tagName))
    const afterStop = await focused()
    assert(afterStop === "Start", `after stopping the web sandbox with the keyboard, focus should move to Start, not ${JSON.stringify(afterStop)}`)
    await A.keyboard.press("Enter")
    await A.getByRole("button", { name: "Restart", exact: true }).and(A.locator(":enabled")).waitFor({ timeout: 90000 })
    await A.waitForTimeout(300)
    const afterStart = await focused()
    assert(
      afterStart === "Restart" || afterStart === "Stop",
      `after starting the web sandbox with the keyboard, focus should stay on its buttons, not ${JSON.stringify(afterStart)}`,
    )
    const restart = A.getByRole("button", { name: "Restart", exact: true })
    await restart.focus()
    await A.keyboard.press("Enter")
    await A.getByRole("alertdialog").getByRole("button", { name: "Restart" }).click()
    await A.locator("#main").getByText("Web sandbox: Starting.").waitFor({ state: "attached", timeout: 30000 })
    await A.waitForTimeout(500)
    const whileRestarting = await focused()
    assert(
      whileRestarting === "Stop",
      `while the web sandbox restarts, Restart is disabled, so focus should move to Stop, not ${JSON.stringify(whileRestarting)}`,
    )
  },
  { model: false, vm: true, config: { web: { base_domain: "apps.test" } } },
)
