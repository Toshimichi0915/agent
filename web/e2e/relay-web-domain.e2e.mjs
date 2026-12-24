import { ADMIN_PW, assert, run } from "./lib.mjs"
import { CONSOLE, giveCertificates, openDirectly, screenshots, startRelay } from "./relay-lib.mjs"

const BASE = "mybrand.dev"
const shot = screenshots("e2e-shots-relay-web-domain")

await run("relay-web-domain", async (t) => {
  const { ca, relay, enroll } = await startRelay(t, { plan: "oss" })
  relay.enrollment.web_base_domain = BASE
  const before = await t.page()
  await t.login(before, "admin", ADMIN_PW)
  await enroll()
  const { cert, browser, open, describe } = await openDirectly(t, ca)
  giveCertificates(t, cert)
  try {
    const A = await open("admin", ADMIN_PW)
    const dialog = A.getByRole("dialog")
    const alert = A.getByRole("alertdialog")
    const button = (name) => dialog.getByRole("button", { name, exact: true })
    const says = (text) => A.getByText(text, { exact: true }).last().waitFor()
    const typed = dialog.getByLabel("Domain name")
    const redirect = dialog.getByRole("switch")
    const records = dialog.getByRole("list", { name: "DNS records" })
    const snapshot = async () => (await t.api(A, "GET", "/api/snapshot")).body
    const site = async (name) => (await snapshot()).webSites.find((one) => one.name === name)
    const { me } = await snapshot()
    const workspace = (await t.api(A, "POST", "/api/workspaces", { name: "brand", ownerKind: "user", ownerId: me.id })).body.id
    for (const [i, name] of ["blog", "shop"].entries()) {
      const app = { name, subdomain: name, command: "npm start", port: 3000 + i, cwd: ".", visibility: "public", credentialIds: [], enabled: true }
      await t.api(A, "POST", `/api/workspaces/${workspace}/web-sites`, app)
    }
    const openDomain = async (name) => {
      await A.goto(`${CONSOLE}/w/${workspace}/apps`)
      await A.getByRole("button", { name: new RegExp(`^(Custom domain for|Domain of) ${name}$`) }).click()
      await typed.waitFor()
    }

    await openDomain("blog")
    await dialog.getByText(`One app can also use ${BASE} itself.`, { exact: false }).waitFor()
    await typed.fill("brand.dev")
    await redirect.click()
    await typed.fill(BASE)
    assert((await redirect.isDisabled()) && !(await redirect.isChecked()), "www can't redirect to the web apps' domain")
    await dialog.getByText(`Unavailable because www.${BASE} is an app address on this server.`).waitFor()
    await dialog.getByText(`Save ${BASE} first.`, { exact: false }).waitFor()
    assert((await button("Use www as address").count()) === 0, "the address can change once the domain is saved")
    await dialog.getByText(`${BASE} needs records of its own`, { exact: false }).waitFor()
    assert((await records.getByText(`www.${BASE}`).count()) === 0, "there is no record for www")
    await shot(A, "typed")
    await button("Save custom domain").click()
    await says("Custom domain saved — waiting for DNS verification")

    const { txt } = (await site("blog")).relay.customDomain.dns
    relay.dns.set(BASE, { a: relay.policy.edge_dns_targets.ipv4 })
    relay.dns.set(txt.name, { txt: [txt.value] })
    await button("Verify DNS now").click()
    await dialog.getByRole("status").getByText(`${BASE}: HTTPS active.`).waitFor({ state: "attached" })
    await shot(A, "active")

    await button("Use www as address").click()
    await alert.getByText(`Links to its current address, blog.${BASE}, stop working.`, { exact: false }).waitFor()
    await shot(A, "confirm")
    await alert.getByRole("button", { name: "Change address" }).click()
    await says(`Address changed to www.${BASE}`)
    await dialog.getByText(`This app already has the address www.${BASE}`).waitFor()
    await typed.and(A.locator(":focus")).waitFor()
    assert((await site("blog")).subdomain === "www" && (await site("blog")).relay.customDomain.status === "active", "the domain should stay on")
    await shot(A, "both-names")

    await t.api(A, "DELETE", `/api/web-sites/${(await site("blog")).id}/domain`)
    await openDomain("shop")
    await typed.fill(BASE)
    await dialog.getByText(`www.${BASE} belongs to “blog”`).waitFor()
    await shot(A, "www-taken")
    await button("Save custom domain").click()
    await says("Custom domain saved — waiting for DNS verification")

    t.db((db) =>
      db
        .prepare(
          "UPDATE relay_domains SET www_redirect = 1, status = 'active', error = NULL, www_status = 'error', www_error = 'invalid_domain' WHERE domain = ?",
        )
        .run(BASE),
    )
    await openDomain("shop")
    await dialog.getByText("This name can't redirect", { exact: false }).waitFor()
    await dialog.getByText("Turn it off, then select “Update domain”.", { exact: false }).waitFor()
    assert((await typed.getAttribute("aria-invalid")) !== "true", "the domain itself is still fine")
    await shot(A, "leftover-redirect")
    await redirect.click()
    await button("Update domain").click()
    await says("www redirect turned off")
    assert(await redirect.isDisabled(), "the redirect can't be turned on again")
    assert(!(await site("shop")).relay.customDomain.wwwRedirect, "the redirect should be off")

    t.db((db) => db.prepare("UPDATE relay_domains SET domain = ?, status = 'error', error = 'invalid_domain'").run(`store.${BASE}`))
    await openDomain("shop")
    await dialog.getByText(`hortus gives out the addresses under ${BASE}.`, { exact: false }).waitFor()
    assert(await button("Activate domain").isDisabled(), "a domain that can't work any more can't be activated")
    assert((await records.count()) === 0, "a domain that can't work any more needs no records")
    await shot(A, "now-an-app-address")

    await A.goto(`${CONSOLE}/settings/admin/workspaces`)
    await A.getByText(`Web apps use all of ${BASE}`).waitFor()
    await shot(A, "whole-domain")
    await A.goto(`${CONSOLE}/settings/admin/relay`)
    await A.getByText(`One public app can also use ${BASE} itself`, { exact: false }).waitFor()
    await shot(A, "relay-settings")
  } catch (e) {
    await describe()
    throw e
  } finally {
    await browser.close()
  }
  await t.stopDaemon()
  await relay.stop()
})
