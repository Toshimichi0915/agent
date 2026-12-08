import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "rv4-nameless",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const site = (
      await t.api(A, "POST", `/api/workspaces/${wid}/web-sites`, {
        name: "dash",
        subdomain: "dash",
        command: "npm start",
        port: 3000,
        cwd: ".",
        visibility: "private",
        credentialIds: [],
        enabled: true,
      })
    ).body.id
    await A.goto(`${t.BASE}/w/${wid}/apps`)
    const start = A.getByRole("button", { name: "Start", exact: true })
    await start.and(A.locator(":enabled")).waitFor({ timeout: 30000 })
    await start.focus()
    await t.api(A, "POST", `/api/web-sites/${site}/enabled`, { enabled: false })
    await A.locator("#main li").getByText("Off", { exact: true }).waitFor()
    await A.waitForTimeout(500)
    const focused = await A.evaluate(() => {
      const e = document.activeElement
      return {
        tag: e?.tagName,
        role: e?.getAttribute("role"),
        name: e?.getAttribute("aria-label") ?? e?.getAttribute("aria-labelledby"),
        outline: e ? getComputedStyle(e).outlineStyle : null,
        text: e?.textContent?.trim().slice(0, 40),
      }
    })
    assert(
      !(focused.tag === "SPAN" && !focused.role && !focused.name),
      `with focus on the web sandbox's Start button, turning off the last app disables Start and focus is left on the buttons' wrapper, a ${focused.tag} with no role, no name and outline ${focused.outline} (text ${JSON.stringify(focused.text)}), so keyboard and screen reader users lose their place`,
    )
  },
  { model: false, vm: false, config: { web: { base_domain: "apps.test" } } },
)
