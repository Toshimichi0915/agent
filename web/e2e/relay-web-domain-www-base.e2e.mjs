import { ADMIN_PW, assert, run } from "./lib.mjs"
import { CONSOLE, giveCertificates, openDirectly, startRelay } from "./relay-lib.mjs"

const DOMAIN = "mybrand.dev"

await run("relay-web-domain-www-base", async (t) => {
  const { ca, relay, enroll } = await startRelay(t, { plan: "oss" })
  relay.enrollment.web_base_domain = `www.${DOMAIN}`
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
    await t.api(page, "PUT", `/api/web-sites/${(await snapshot()).webSites[0].id}/domain`, { domain: DOMAIN, wwwRedirect: false })
    t.db((db) =>
      db
        .prepare(
          "UPDATE relay_domains SET www_redirect = 1, status = 'active', error = NULL, www_status = 'error', www_error = 'invalid_domain' WHERE domain = ?",
        )
        .run(DOMAIN),
    )
    await page.goto(`${CONSOLE}/w/${id}/apps`)
    await page.getByRole("button", { name: "Domain of blog" }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByText("The domain without www isn't affected.", { exact: false }).waitFor()
    const field = dialog.getByLabel("Domain name")
    assert((await field.getAttribute("aria-invalid")) !== "true", "the working domain shouldn't be marked as wrong because its www redirect stopped")

    await dialog.getByRole("switch").click()
    await dialog.getByRole("button", { name: "Update domain" }).click()
    await page.getByText("www redirect turned off", { exact: true }).last().waitFor()
  } finally {
    await browser.close()
  }
  await t.stopDaemon()
  await relay.stop()
})
