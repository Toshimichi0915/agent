import { ADMIN_PW, assert, run } from "./lib.mjs"
import { CONSOLE, giveCertificates, openDirectly, startRelay } from "./relay-lib.mjs"

const BASE = "mybrand.dev"

await run("relay-web-domain-stale-address", async (t) => {
  const { ca, relay, enroll } = await startRelay(t, { plan: "oss" })
  relay.enrollment.web_base_domain = BASE
  const before = await t.page()
  await t.login(before, "admin", ADMIN_PW)
  await enroll()
  const { cert, browser, open } = await openDirectly(t, ca)
  giveCertificates(t, cert)
  try {
    const page = await open("admin", ADMIN_PW)
    const snapshot = async () => (await t.api(page, "GET", "/api/snapshot")).body
    const { me } = await snapshot()
    const { id } = (await t.api(page, "POST", "/api/workspaces", { name: "brand", ownerKind: "user", ownerId: me.id })).body
    const app = { name: "blog", subdomain: "blog", port: 3000, visibility: "public", command: "npm start", cwd: ".", credentialIds: [], enabled: true }
    await t.api(page, "POST", `/api/workspaces/${id}/web-sites`, app)
    const site = async () => (await snapshot()).webSites[0]
    const { id: siteId } = await site()
    await t.api(page, "PUT", `/api/web-sites/${siteId}/domain`, { domain: BASE, wwwRedirect: false })

    await page.goto(`${CONSOLE}/w/${id}/apps`)
    await page.getByRole("button", { name: "Domain of blog" }).click()
    await page.getByRole("dialog").getByRole("button", { name: "Use www as address" }).click()
    const question = page.getByRole("alertdialog")
    await question.waitFor()
    await t.api(page, "PUT", `/api/web-sites/${siteId}`, { ...app, command: "npm run fixed", enabled: false })
    await page.getByRole("heading", { name: "Custom domain · blog", includeHidden: true }).getByText("Paused", { exact: true }).waitFor({ state: "attached" })
    await question.getByRole("button", { name: "Change address" }).click()
    await page.getByText(`Address changed to www.${BASE}`).last().waitFor()

    const { subdomain, command, enabled } = await site()
    assert(subdomain === "www", "the address should change")
    assert(
      command === "npm run fixed" && !enabled,
      `only the address should change, but someone's newer changes were undone: command “${command}”, turned ${enabled ? "on" : "off"}`,
    )
  } finally {
    await browser.close()
  }
  await t.stopDaemon()
  await relay.stop()
})
