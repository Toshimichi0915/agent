import { ADMIN_PW, assert, run } from "./lib.mjs"
import { CONSOLE, giveCertificates, openDirectly, startRelay } from "./relay-lib.mjs"

const BASE = "mybrand.dev"

await run("relay-web-domain-www-record", async (t) => {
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
    await t.api(page, "PUT", `/api/web-sites/${(await snapshot()).webSites[0].id}/domain`, { domain: BASE, wwwRedirect: false })
    t.db((db) =>
      db
        .prepare(
          "UPDATE relay_domains SET www_redirect = 1, status = 'active', error = NULL, www_status = 'error', www_error = 'invalid_domain' WHERE domain = ?",
        )
        .run(BASE),
    )
    await page.goto(`${CONSOLE}/w/${id}/apps`)
    await page.getByRole("button", { name: "Domain of blog" }).click()
    const dialog = page.getByRole("dialog")
    const records = dialog.getByRole("list", { name: "DNS records" })
    await records.getByText(`_hortus-verify.${BASE}`, { exact: true }).waitFor()
    const wwwRecords = () => records.getByText(`www.${BASE}`, { exact: true }).count()
    assert((await wwwRecords()) === 0, "there should be no record for www, because it is an app address")
    for (const typed of ["", "brand"]) {
      await dialog.getByLabel("Domain name").fill(typed)
      await records.getByText(`_hortus-verify.${BASE}`, { exact: true }).waitFor()
      assert((await wwwRecords()) === 0, `with “${typed}” in the field, the records of ${BASE} tell people to point the app address www.${BASE} at ${BASE}`)
    }
  } finally {
    await browser.close()
  }
  await t.stopDaemon()
  await relay.stop()
})
