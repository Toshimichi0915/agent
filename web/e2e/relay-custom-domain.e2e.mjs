import { EDGE_TARGETS } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { CONSOLE, giveCertificates, openDirectly, screenshots, startRelay } from "./relay-lib.mjs"

const shot = screenshots("e2e-shots-relay-domain")

await run("relay-custom-domain", async (t) => {
  const { ca, relay, enroll } = await startRelay(t, { plan: "paid", max_web_sites: 6, max_custom_domains: 2 })
  const before = await t.page()
  await t.login(before, "admin", ADMIN_PW)
  await enroll()
  const { cert, browser, open, describe } = await openDirectly(t, ca)
  giveCertificates(t, cert)
  try {
    const A = await open("admin", ADMIN_PW)
    await A.evaluate(() => sessionStorage.setItem("pretend", "running"))
    const main = A.locator("#main")
    const alert = A.getByRole("alertdialog")
    const dialog = A.getByRole("dialog")
    const button = (name) => dialog.getByRole("button", { name, exact: true })
    const says = (text) => A.getByText(text, { exact: true }).last().waitFor()
    const focused = (locator) => locator.evaluate((element) => element === document.activeElement)
    const getsFocus = (locator) => locator.and(A.locator(":focus")).waitFor()
    const snapshot = async () => (await t.api(A, "GET", "/api/snapshot")).body
    const { me } = await snapshot()
    const workspace = (await t.api(A, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId: me.id })).body.id
    const names = ["shop", "blog", "docs", "wiki"]
    for (const [i, name] of names.entries()) {
      const app = { name, subdomain: name, command: "npm start", port: 3000 + i, cwd: ".", visibility: name === "wiki" ? "private" : "public" }
      await t.api(A, "POST", `/api/workspaces/${workspace}/web-sites`, { ...app, credentialIds: [], enabled: true })
    }
    const site = async (name = "shop") => (await snapshot()).webSites.find((one) => one.name === name)
    const take = async (name, domain) => t.api(A, "PUT", `/api/web-sites/${(await site(name)).id}/domain`, { domain, wwwRedirect: false })
    await take("blog", "taken.dev")
    const row = (name) => main.locator("li", { has: A.getByRole("button", { name: `Actions for ${name}` }) })
    const openDomain = async (name = "shop") => {
      await row(name)
        .getByRole("button", { name: new RegExp(`^(Custom domain for|Domain of) ${name}$`) })
        .click()
      await dialog.getByRole("heading", { name: `Custom domain · ${name}` }).waitFor()
    }
    const close = async () => {
      await A.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
    }
    const typed = dialog.getByLabel("Domain name")
    const status = (text) => dialog.getByRole("status").getByText(text, { exact: false }).first().waitFor({ state: "attached" })

    await A.goto(`${CONSOLE}/w/${workspace}/apps`)
    await openDomain()
    assert(await focused(typed), "the domain should be ready to type")
    assert(await button("Save custom domain").isDisabled(), "there is nothing to save yet")
    await shot(A, "empty")
    await typed.fill("shop.demo.apps.test")
    assert((await typed.getAttribute("aria-invalid")) === "true", "a domain that nobody can own should be refused")
    await typed.fill("taken.dev")
    await dialog.getByText("Another app on this server already uses taken.dev.", { exact: false }).waitFor()
    assert(await button("Save custom domain").isDisabled(), "a domain of another app can't be saved")
    await shot(A, "problem")
    await typed.fill("status.mybrand.dev")
    await dialog.getByText("_hortus-verify.status.mybrand.dev", { exact: true }).waitFor()
    await dialog.getByText(EDGE_TARGETS.cname_target, { exact: true }).waitFor()
    assert((await site()).relay.customDomain === null, "seeing the records shouldn't save the domain")
    await shot(A, "typed")
    await typed.fill("bücher.dev")
    await dialog.getByText("In DNS, bücher.dev is written xn--bcher-kva.dev.").waitFor()
    await dialog.getByRole("switch", { name: "Redirect www.bücher.dev → bücher.dev" }).click()
    await button("Save custom domain").click()
    await says("Custom domain saved — waiting for DNS verification")
    assert(await focused(dialog.getByRole("heading", { name: "DNS records to add" })), "the focus should move to the next step")
    const domain = "xn--bcher-kva.dev"
    const { txt } = (await site()).relay.customDomain.dns
    await dialog.getByText(txt.value, { exact: true }).waitFor()
    await status("bücher.dev: Waiting for DNS.")
    const step = (name) => dialog.getByRole("listitem").filter({ hasText: name })
    assert((await step("1. Verify DNS").getAttribute("aria-current")) === "step", "verifying DNS should be the current step")
    await shot(A, "waiting")

    relay.dns.set(domain, { a: ["198.51.100.7"] })
    relay.dns.set(txt.name, { txt: [txt.value] })
    await button("Verify DNS now").click()
    await says("DNS check found an issue — see details below")
    await dialog.getByText("DNS doesn't point to the Relay yet.", { exact: false }).waitFor()
    await dialog.getByText("198.51.100.7", { exact: false }).first().waitFor()
    await dialog.getByText("Matched", { exact: true }).waitFor()
    await shot(A, "wrong-target")
    relay.dns.set(domain, { a: EDGE_TARGETS.ipv4, aaaa: EDGE_TARGETS.ipv6 })
    relay.dns.set(`www.${domain}`, { a: EDGE_TARGETS.ipv4, aaaa: EDGE_TARGETS.ipv6 })
    await A.waitForTimeout(5000)
    await button("Verify DNS now").click()
    await says("bücher.dev is verified and HTTPS is active")
    await status("bücher.dev: HTTPS active. www.bücher.dev: Redirecting.")
    await dialog.getByText("HTTPS certificate active (ECDSA P-384)").waitFor()
    await dialog.getByText("Redirects to https://bücher.dev").waitFor()
    assert((await dialog.getByText("Verify DNS", { exact: false }).count()) > 0, "the steps should stay")
    await shot(A, "active")
    await close()
    assert(await focused(row("shop").getByRole("button", { name: "Domain of shop" })), "the focus should return to the row")
    await row("shop").getByRole("link", { name: "bücher.dev" }).waitFor()
    await row("shop").getByText("www · Redirecting", { exact: true }).waitFor()
    await row("shop").getByText("shop.demo.apps.test (not indexed)", { exact: true }).waitFor()
    assert((await row("shop").getByText("HTTPS ready").count()) === 0, "one certificate pill is enough")
    await shot(A, "row-active")

    relay.update("custom_domain", domain, { status: "active", error: "acme_failed", message: "The order timed out." })
    await main.getByRole("status").getByText("bücher.dev: Needs attention.").waitFor({ state: "attached" })

    const states = {
      "setting-up": [{ status: "provisioning_tls" }, "Setting up HTTPS…", null],
      "https-error": [
        { status: "provisioning_tls", error: "caa_forbidden", message: "ca.test isn't allowed." },
        "HTTPS error",
        "Update them to allow the Relay's",
      ],
      attention: [{ status: "active", error: "txt_expiring" }, "Needs attention", "Add it again within 7 days"],
      quota: [{ status: "paused_quota", error: "quota_exceeded" }, "Paused (limit reached)", "The Relay's custom domain limit is full"],
      blocked: [{ status: "blocked", error: "blocked_domain" }, "Blocked", "The Relay's operator blocks this domain."],
      reclaimed: [{ status: "error", error: "domain_reclaimed" }, "Needs attention", "Another hortus server verified that it owns this domain"],
    }
    for (const [name, [update, label, text]] of Object.entries(states)) {
      const { status: now, error = null, message = null } = update
      t.db((db) => db.prepare("UPDATE relay_domains SET status = ?, error = ?, message = ? WHERE domain = ?").run(now, error, message, domain))
      await A.reload()
      const pill = row("shop").getByRole("button", { name: new RegExp(`bücher\\.dev:? ?${label.replace(/[()]/g, "\\$&")}`) })
      await pill.click()
      await status(`bücher.dev: ${label}.`)
      if (text) await dialog.getByText(text, { exact: false }).waitFor()
      const isStopped = !["provisioning_tls", "active"].includes(now)
      assert((await button("Activate domain").count()) === (isStopped ? 1 : 0), `${name} has the wrong actions`)
      assert((await button("Pause domain").count()) === (isStopped ? 0 : 1), `${name} has the wrong actions`)
      assert((await button("Verify DNS now").count()) === (isStopped ? 0 : 1), `${name} can${isStopped ? "'t" : ""} be verified`)
      await shot(A, name)
      await close()
      assert(await focused(pill), "the focus should return to the row")
    }

    const asDomain = (from, to) =>
      t.db((db) =>
        db.prepare("UPDATE relay_domains SET domain = ?, status = 'provisioning_tls', error = 'caa_forbidden', message = NULL WHERE domain = ?").run(to, from),
      )
    t.db((db) => db.prepare("UPDATE relay_domains SET observed = json_set(observed, '$.cname', ?) WHERE domain = ?").run(EDGE_TARGETS.cname_target, domain))
    asDomain(domain, "app.mybrand.dev")
    await A.reload()
    await openDomain()
    const caa = dialog.getByRole("list", { name: "DNS records" }).getByRole("listitem").filter({ hasText: "CAA" }).first()
    await caa.getByText("point app.mybrand.dev at the Relay with A or AAAA records instead. Or add this record to mybrand.dev", { exact: false }).waitFor()
    await shot(A, "caa-cname")
    await close()
    asDomain("app.mybrand.dev", domain)
    t.db((db) => db.prepare("UPDATE relay_domains SET status = 'active', error = NULL, www_status = 'active', www_error = NULL WHERE domain = ?").run(domain))
    await A.reload()

    await openDomain()
    await button("Pause domain").click()
    await alert.getByRole("heading", { name: "Pause bücher.dev?" }).waitFor()
    await alert.getByRole("button", { name: "Pause domain" }).click()
    await says("bücher.dev paused")
    await status("bücher.dev: Paused.")
    await getsFocus(button("Activate domain"))
    await shot(A, "paused")
    await close()

    await take("docs", "docs.dev")
    await main.getByText("Custom domains: 2 / 2").waitFor()
    await openDomain()
    await dialog.getByText("Custom domain limit reached (2 of 2)", { exact: true }).waitFor()
    assert(await button("Activate domain").isDisabled(), "there is no place for this domain")
    await shot(A, "limit")
    await button("Pause taken.dev").click()
    await alert.getByText("“blog” stays online at its default address", { exact: false }).waitFor()
    await alert.getByRole("button", { name: "Pause domain" }).click()
    await says("taken.dev paused")
    await dialog.getByText("Custom domain limit reached", { exact: false }).waitFor({ state: "hidden" })
    await getsFocus(typed)
    await button("Activate domain").click()
    await says("Custom domain activated — verifying DNS")
    await button("Pause domain").waitFor()
    await close()
    assert((await site("blog")).relay.customDomain.status === "paused_manually", "the other domain should be paused")

    await openDomain()
    await typed.fill("shop.bücher.dev")
    await dialog.getByText("before verifying DNS.", { exact: false }).waitFor()
    assert(await button("Verify DNS now").isDisabled(), "the new domain has to be saved before it is checked")
    await button("Update domain").click()
    await alert.getByRole("heading", { name: "Replace bücher.dev?" }).waitFor()
    await alert.getByRole("button", { name: "Cancel" }).click()
    await alert.waitFor({ state: "hidden" })
    await close()

    const menu = async (name, item) => {
      await A.getByRole("button", { name: `Actions for ${name}` }).click()
      await A.getByRole("menuitem", { name: item, exact: true }).click()
    }
    await menu("wiki", "Custom domain…")
    await dialog.getByText("Available on public apps only", { exact: true }).waitFor()
    assert((await typed.count()) === 0, "a private app can't have a custom domain")
    await shot(A, "private")
    await button("Done").click()
    await dialog.waitFor({ state: "hidden" })
    assert(await focused(A.getByRole("button", { name: "Actions for wiki" })), "the focus should return to the menu")

    relay.onUpgrade = () => "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"
    for (const { socket } of relay.connections) socket.terminate()
    await main.getByText("This server isn't connected to its Relay", { exact: true }).waitFor()
    await openDomain()
    await dialog.getByText("Relay is disconnected", { exact: true }).waitFor()
    assert((await button("Verify DNS now").count()) === 0, "DNS can't be verified without a connection")
    await shot(A, "not-connected")
    await close()
    relay.onUpgrade = null
    await t.api(A, "POST", "/api/admin/relay/reconnect")
    await main.getByText("This server isn't connected to its Relay", { exact: true }).waitFor({ state: "hidden" })

    await menu("shop", "Turn off")
    await alert.getByText("The app stops and its addresses (including bücher.dev) stop responding.", { exact: false }).waitFor()
    await alert.getByRole("button", { name: "Turn off" }).click()
    await row("shop").getByText("Paused", { exact: true }).waitFor()
    await openDomain()
    await dialog.getByText("App is turned off", { exact: true }).waitFor()
    assert((await button("Activate domain").count()) === 0, "the app has to be turned on first")
    await shot(A, "app-off")
    await button("Remove").click()
    await alert.getByRole("button", { name: "Remove domain" }).click()
    await says("Custom domain removed")
    await getsFocus(dialog.getByRole("group", { name: "Old DNS records to delete" }))
    assert((await typed.inputValue()) === "", "the form should be empty again")
    assert((await site()).relay.customDomain === null, "the domain should be removed")
    await close()

    relay.changePolicy({ plan: "free", custom_domains_allowed: false })
    await main.getByText("Custom domains: 0 / 0 (Free)").waitFor()
    await openDomain("docs")
    await dialog.getByText("0 of 0 custom domains — Free plan", { exact: true }).waitFor()
    await dialog.getByText("docs.dev", { exact: true }).waitFor()
    assert(await dialog.getByRole("link", { name: "Upgrade plan" }).count(), "a plan without custom domains can be upgraded")
    await shot(A, "no-domains-in-plan")
    await close()
    await t.api(A, "PATCH", "/api/admin/relay/settings", { publicApps: false })
    await openDomain("docs")
    await dialog.getByText("Public edge delivery is off", { exact: true }).waitFor()
    await shot(A, "passthrough-only")
    await button("Remove docs.dev").click()
    await alert.getByRole("button", { name: "Remove domain" }).click()
    await says("Custom domain removed")
    await getsFocus(dialog.getByRole("group", { name: "Old DNS records to delete" }))
  } catch (e) {
    await describe()
    throw e
  } finally {
    await browser.close()
  }
  await t.stopDaemon()
  await relay.stop()
})
