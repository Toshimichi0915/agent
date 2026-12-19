import { mkdirSync, readFileSync, writeFileSync } from "node:fs"

import { createFakeCa } from "../../test/fake-ca.ts"
import { startFakeRelay } from "../../test/fake-relay.ts"
import { APPS_DOMAIN, CONSOLE_HOST, EDGE_TARGETS, RELAY_TOKEN } from "./fake-internet.mjs"
import { ADMIN_PW, assert, hortus, launch, NO_AUTHORITY, ROOT, run, USER_PW } from "./lib.mjs"

const SHOTS = `${ROOT}/.tmp/e2e-shots-relay`
const CONSOLE = `https://${CONSOLE_HOST}`

const day = (days) => new Date(Date.now() + days * 86_400_000).toISOString()

function pretending() {
  const ask = window.fetch
  window.fetch = async (...args) => {
    const response = await ask(...args)
    const what = sessionStorage.getItem("pretend")
    if (args[0] !== "/api/snapshot" || !what) return response
    const snapshot = await response.json()
    if (what === "only-relay") Object.assign(snapshot.ssh, { direct: null, relay: { ...snapshot.ssh.relay, privateAuthority: true } })
    if (what === "visit") snapshot.admin.relay.carriesThisVisit = true
    if (what === "running") {
      for (const box of snapshot.webSandboxes) Object.assign(box, { status: "running", stoppedReason: null })
      for (const site of snapshot.webSites) if (site.enabled) site.process = { state: "running", exitCode: null, since: new Date().toISOString() }
    }
    return Response.json(snapshot)
  }
}

let shots = 0
async function shot(page, name) {
  const size = page.viewportSize()
  const isDialog = (await page.getByRole("dialog").or(page.getByRole("alertdialog")).count()) > 0
  const tooWide = () => {
    const boxes = [document.documentElement, ...document.querySelectorAll("#main, [role=dialog], [role=dialog] .overflow-y-auto, [role=alertdialog]")]
    return Math.max(...boxes.map((box) => box.scrollWidth - box.clientWidth))
  }
  await page.setViewportSize({ width: 380, height: 900 })
  const overflow = await page.evaluate(tooWide)
  assert(overflow <= 0, `${name} is ${overflow} px too wide for a 380 px screen`)
  if (process.env.E2E_SHOTS) {
    mkdirSync(SHOTS, { recursive: true })
    const number = String(++shots).padStart(2, "0")
    for (const width of [1280, 380]) {
      await page.setViewportSize({ width, height: 900 })
      await page.waitForTimeout(150)
      const height = isDialog ? 900 : await page.locator("#main").evaluate((main) => Math.max(900, main.scrollHeight + 160))
      await page.setViewportSize({ width, height })
      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme })
        await page.waitForTimeout(150)
        await page.screenshot({ path: `${SHOTS}/${number}-${name}-${colorScheme}-${width}.png` })
      }
    }
    await page.emulateMedia({ colorScheme: "light" })
  }
  await page.setViewportSize(size)
}

await run("relay-settings", async (t) => {
  const config = `${t.HOME}/hortusd.json`
  const ca = await createFakeCa()
  const relay = await startFakeRelay(ca)
  relay.tokens = [RELAY_TOKEN]
  relay.enrollment = { instance_id: "demo", console_host: CONSOLE_HOST, web_base_domain: APPS_DOMAIN }
  Object.assign(relay.policy, {
    plan: "Starter",
    max_web_sites: 5,
    max_custom_domains: 2,
    upgrade_url: "https://relay.test/plans",
    edge_dns_targets: EDGE_TARGETS,
  })
  writeFileSync(`${t.HOME}/relay-ca.pem`, relay.ca)

  const before = await t.page()
  await t.login(before, "admin", ADMIN_PW)
  await before.goto(`${t.BASE}/settings/admin/relay`)
  await before.getByRole("heading", { name: "Relay", level: 1 }).waitFor()
  await before.getByText("hortus relay login", { exact: true }).waitFor()
  await shot(before, "never-enrolled")
  const bob = await t.addUser(before, "bob")

  const enroll = ["relay", "enroll", "--endpoint", relay.endpoint, "--ca", `${t.HOME}/relay-ca.pem`, "--token"]
  const output = await hortus(t.HOME, enroll, `${RELAY_TOKEN}\ny\ny\n`)
  assert(output.includes("Restart hortusd to start using the relay."), `enrolling failed:\n${output}`)

  await before.getByText("Restart hortusd to start using the relay").waitFor()
  await before.getByText("Restart needed", { exact: true }).waitFor()
  assert(await before.getByRole("switch", { name: "Use the relay" }).isChecked(), "the relay should be shown as turned on before the restart")
  await shot(before, "restart-needed")

  const relaySwitch = before.getByRole("switch", { name: "Use the relay" })
  const question = before.getByRole("alertdialog")
  await relaySwitch.click()
  await question.getByText(`Before you restart hortusd, set console.base_url in hortusd.json back to ${t.BASE}.`, { exact: false }).waitFor()
  await question.getByText("Before you restart hortusd, set web.base_domain in hortusd.json back to", { exact: false }).waitFor()
  await shot(before, "confirm-off-before-restart")
  await question.getByRole("button", { name: "Turn off" }).click()
  await before.getByText("Without the relay, this server needs other addresses").waitFor()
  assert((await before.getByText("Restart hortusd to", { exact: false }).count()) === 0, "nothing should ask for a restart that locks everyone out")
  await shot(before, "off-before-restart")
  await relaySwitch.click()
  await before.getByText("Restart hortusd to start using the relay").waitFor()

  await t.stopDaemon()
  const { key, cert } = await ca.issue(CONSOLE_HOST)
  writeFileSync(`${t.HOME}/console.key`, key)
  writeFileSync(`${t.HOME}/console.pem`, cert)
  const saved = JSON.parse(readFileSync(config, "utf8"))
  saved.ssh.public_host = "ssh.hortus.test:2222"
  saved.console.tls = { cert: `${t.HOME}/console.pem`, key: `${t.HOME}/console.key` }
  writeFileSync(config, JSON.stringify(saved))
  await t.startDaemon()

  const browser = await launch([`--host-resolver-rules=MAP ${CONSOLE_HOST}:443 ${saved.console.listen}`])
  const open = async (username, password) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } })
    await context.addInitScript(pretending)
    const page = await context.newPage()
    page.on("pageerror", (e) => t.errors.push(`pageerror: ${e.message}`))
    await page.goto(`${CONSOLE}/login`)
    await page.getByLabel("Username").fill(username)
    await page.getByLabel("Password").fill(password)
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    await page.waitForURL((u) => !u.pathname.startsWith("/login"))
    return page
  }
  try {
    const A = await open("admin", ADMIN_PW)
    const pretend = (what) => A.evaluate((what) => sessionStorage.setItem("pretend", what), what)
    const main = A.locator("#main")
    const alert = A.getByRole("alertdialog")
    const dialog = A.getByRole("dialog")
    const status = main.getByRole("status")
    const focused = (locator) => locator.evaluate((element) => element === document.activeElement)
    const settings = () => JSON.parse(readFileSync(config, "utf8")).relay
    const toggle = (name) => main.getByRole("switch", { name, exact: true })
    const shows = (label) => status.getByText(label, { exact: true }).waitFor()

    await A.goto(`${CONSOLE}/settings/admin/relay`)
    await shows("Connected, but not ready")
    await main.getByText("No certificate", { exact: true }).waitFor()
    await main.getByText("This server can't reach the certificate authority.", { exact: false }).first().waitFor()
    await main.getByText("Paid plan").waitFor()
    const changePlan = main.getByRole("link", { name: "Change plan" })
    assert((await changePlan.getAttribute("href")) === "https://relay.test/plans", "the relay's link should lead to its plans")
    await shot(A, "connected-no-certificate")
    const orders = () => t.db((db) => db.prepare("SELECT count(*) AS count FROM relay_acme_orders WHERE name = ?").get(CONSOLE_HOST).count)
    const ordersBefore = orders()
    await main.getByRole("button", { name: `Try to get the certificate for ${CONSOLE_HOST} again now` }).click()
    await A.getByText("hortus is trying again.", { exact: true }).waitFor()
    await main.getByRole("button", { name: `Try to get the certificate for ${CONSOLE_HOST} again now` }).waitFor()
    assert(orders() === ordersBefore + 1, "the button should have led to another attempt")
    assert(await A.evaluate(() => document.activeElement !== document.body), "the focus shouldn't be lost while hortus tries again")
    t.db((db) => db.prepare("UPDATE relay_acme_orders SET error = NULL").run())
    await A.reload()
    await main.getByText("No certificate yet", { exact: true }).first().waitFor()
    await main
      .getByText(/^hortus was interrupted while it was getting one\. hortus tries again in \d+ min\.$/)
      .first()
      .waitFor()
    await shot(A, "certificate-interrupted")

    relay.changePolicy({ upgrade_url: null })
    await changePlan.waitFor({ state: "hidden" })
    relay.changePolicy({ plan: "oss", allow_public_sites: false })
    await main.getByRole("heading", { name: "Limits" }).waitFor()
    await main.getByText("Up to 5 web apps, no public apps, up to 2 custom domains.", { exact: true }).waitFor()
    await shot(A, "limits-without-plan")
    relay.changePolicy({ plan: "Starter", allow_public_sites: true })

    t.db((db) => {
      db.prepare("UPDATE relay_acme_accounts SET terms_accepted = NULL").run()
      const insert = db.prepare(
        "INSERT INTO relay_certificates (name, directory_url, encrypted_private_key, chain, not_before, not_after) VALUES (?, ?, ?, ?, ?, ?)",
      )
      for (const name of [CONSOLE_HOST, "*.demo.apps.test"]) insert.run(name, NO_AUTHORITY, Buffer.from("sealed"), cert, day(-1), day(80))
    })
    await A.reload()
    await main.getByText("Accept the terms of localhost:1").waitFor()
    await shot(A, "terms")
    await main.getByRole("button", { name: "Accept" }).click()
    await main.getByText("Accept the terms of localhost:1").waitFor({ state: "hidden" })
    t.db((db) => db.prepare("UPDATE relay_acme_orders SET error = NULL").run())
    await A.reload()
    await shows("Connected")
    assert((await main.getByText("Ready", { exact: true }).count()) === 2, "both addresses should have a certificate")
    await shot(A, "connected")

    await toggle("Let the relay serve public apps").click()
    await alert.getByRole("heading", { name: "Stop letting the relay serve public apps?" }).waitFor()
    await alert.getByRole("button", { name: "Stop" }).click()
    await main.getByText("Can't read: the Console, private web apps, public web apps and SSH").waitFor()
    assert(settings().l7_public_edge === false, "the setting should be saved")
    assert(await focused(toggle("Let the relay serve public apps")), "the focus should return to the switch")
    await toggle("Let the relay serve public apps").click()
    await alert.getByText("Its operator can then read and change everything", { exact: false }).waitFor()
    await shot(A, "confirm-public-apps")
    await alert.getByRole("button", { name: "Let it serve them" }).click()
    await main.getByText("Can read: web apps that are open to anyone").waitFor()
    await toggle("One certificate for all web apps").click()
    await alert.getByRole("heading", { name: "Get a certificate for each app?" }).waitFor()
    await alert.getByRole("button", { name: "Cancel" }).click()
    assert(await toggle("One certificate for all web apps").isChecked(), "cancelling should leave the setting as it is")
    await toggle("SSH").click()
    await alert.getByText("Everyone who is connected over SSH through the relay is disconnected now.", { exact: false }).waitFor()
    await shot(A, "confirm-ssh")
    await alert.getByRole("button", { name: "Turn off" }).click()
    await alert.waitFor({ state: "hidden" })
    await A.waitForFunction(() => document.querySelector("#relay-ssh").getAttribute("aria-checked") === "false")
    await toggle("SSH").click()
    await A.waitForFunction(() => document.querySelector("#relay-ssh").getAttribute("aria-checked") === "true")

    relay.onUpgrade = () => "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"
    for (const { socket } of relay.connections) socket.terminate()
    await shows("Not connected")
    const failed = (error) => t.db((db) => db.prepare("UPDATE relay_acme_orders SET error = ? WHERE name = ?").run(error, CONSOLE_HOST))
    failed("dns-01_failed")
    await A.reload()
    await main.getByText("hortus tries again once it is connected to the relay.", { exact: false }).waitFor()
    await shot(A, "not-connected")
    failed(null)

    await pretend("visit")
    await A.reload()
    await toggle("Use the relay").click()
    await alert.getByText("You are using the Console through the relay right now.", { exact: false }).waitFor()
    await shot(A, "confirm-off")
    await alert.getByRole("button", { name: "Cancel" }).click()
    assert(await focused(toggle("Use the relay")), "cancelling should return the focus to the switch")
    await pretend("")
    await A.reload()
    await toggle("Use the relay").click()
    await alert.getByRole("button", { name: "Turn off" }).click()
    await shows("Telling the relay")
    await main.getByText("The last attempt failed", { exact: false }).waitFor()
    await shot(A, "leaving")
    relay.onUpgrade = null
    await toggle("Use the relay").click()
    await shows("Connected")
    await toggle("Use the relay").click()
    await alert.getByRole("button", { name: "Turn off" }).click()
    await shows("Off")
    await main.getByText("Without the relay, this server needs other addresses").waitFor()
    await main.getByText(`Nobody can open web apps under ${APPS_DOMAIN} while the relay is off.`, { exact: false }).waitFor()
    await shot(A, "off")
    assert(relay.deletions === 1, "the relay should have been told to delete the addresses")
    relay.onUpgrade = () => null
    await toggle("Use the relay").click()
    await shows("Connecting")
    await shot(A, "connecting")
    relay.onUpgrade = null
    await t.stopDaemon()
    await t.startDaemon()
    await shows("Connected")

    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const group = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${group}/members/${me.id}`, { isAdmin: true })
    await t.api(A, "PUT", `/api/groups/${group}/members/${bob}`, { isAdmin: false })
    const workspace = (await t.api(A, "POST", "/api/workspaces", { name: "shop", ownerKind: "group", ownerId: group })).body.id
    const row = (name) => main.locator("li", { has: A.getByRole("button", { name: `Actions for ${name}` }) })
    const menu = async (name, item) => {
      await A.getByRole("button", { name: `Actions for ${name}` }).click()
      await A.getByRole("menuitem", { name: item }).click()
    }
    await A.goto(`${CONSOLE}/w/${workspace}/apps`)
    await main.getByRole("button", { name: "New web app" }).click()
    await dialog.getByLabel("Name").fill("shop")
    await dialog.getByLabel("Start command").fill("npm start")
    await dialog.getByLabel("Address").fill("shop")
    assert((await dialog.getByText("What the relay keeps copies of").count()) === 0, "a private app has no cached copies")
    await dialog.getByLabel("Anyone with the link").check()
    await dialog.getByText("its operator can read what visitors and the app send each other", { exact: false }).waitFor()
    await dialog.getByLabel("Only what the app allows").check()
    await shot(A, "app-form")
    await dialog.getByRole("button", { name: "Add app" }).click()
    await alert.getByRole("button", { name: "Make public" }).click()
    await dialog.waitFor({ state: "hidden" })
    const shop = async () => (await t.api(A, "GET", "/api/snapshot")).body.webSites.find(({ name }) => name === "shop")
    assert((await shop()).cacheMode === "respect_origin", "the choice should be saved")
    await pretend("running")
    await A.reload()
    await row("shop").getByText("Certificate valid until", { exact: false }).waitFor()
    await shot(A, "app-row")

    relay.update("subdomain", "shop.demo.apps.test", { status: "provisioning_tls" })
    await row("shop").getByText("Getting a certificate.", { exact: true }).waitFor()
    await shot(A, "app-row-getting-certificate")
    relay.update("subdomain", "shop.demo.apps.test", { status: "provisioning_tls", error: "acme_failed", message: "The order timed out." })
    await row("shop").getByText("If this lasts for more than a day, ask a System Admin. The relay says: The order timed out.", { exact: false }).waitFor()
    await shot(A, "app-row-failed")
    relay.update("subdomain", "shop.demo.apps.test", { status: "active" })

    await menu("shop", "Custom domain")
    await dialog.getByRole("heading", { name: "Use your own domain for shop" }).waitFor()
    await dialog.getByLabel("Domain", { exact: true }).fill("shop.demo.apps.test")
    assert((await dialog.getByLabel("Domain", { exact: true }).getAttribute("aria-invalid")) === "true", "a domain that nobody can own should be refused")
    await shot(A, "domain-form-problem")
    await dialog.getByLabel("Domain", { exact: true }).fill("bücher.dev")
    await dialog.getByRole("switch", { name: "Redirect from www" }).click()
    await shot(A, "domain-form")
    await dialog.getByRole("button", { name: "Continue" }).click()
    await dialog.getByRole("heading", { name: "bücher.dev" }).waitFor()
    assert(await focused(dialog.getByRole("heading", { name: "bücher.dev" })), "the focus should move to the next step")
    const domain = "xn--bcher-kva.dev"
    const { txt } = (await shop()).relay.customDomain.dns
    await dialog.getByText(txt.value).waitFor()
    await dialog.getByRole("status").getByText("Waiting for DNS", { exact: true }).first().waitFor()
    await shot(A, "domain-waiting")

    relay.dns.set(domain, { a: ["198.51.100.7"] })
    relay.dns.set(txt.name, { txt: [txt.value] })
    const check = dialog.getByRole("button", { name: "Check now" })
    await check.click()
    await dialog.getByText("leads to 198.51.100.7 instead of the relay.", { exact: false }).waitFor()
    await dialog.getByText("Found in DNS. Keep this record", { exact: false }).waitFor()
    await shot(A, "domain-wrong-target")
    relay.dns.set(domain, { cname: EDGE_TARGETS.cname_target })
    await A.waitForTimeout(5000)
    await check.click()
    await dialog.getByRole("status").getByText("Working", { exact: true }).waitFor()
    await shot(A, "domain-working")
    await A.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await row("shop").getByRole("link", { name: "bücher.dev" }).waitFor()
    await shot(A, "app-row-domain")

    relay.update("custom_domain", domain, { status: "active", error: "acme_failed", message: "The order timed out." })
    await main.getByRole("status").getByText("bücher.dev: Needs attention.").waitFor({ state: "attached" })

    const states = {
      "getting-certificate": [{ status: "provisioning_tls" }, "Getting a certificate"],
      caa: [{ status: "provisioning_tls", error: "caa_forbidden", message: "ca.test isn't allowed by the CAA records." }, "No certificate"],
      attention: [{ status: "active", error: "txt_expiring" }, "Needs attention"],
      quota: [{ status: "paused_quota", error: "quota_exceeded" }, "Paused"],
      blocked: [{ status: "blocked", error: "blocked_domain" }, "Blocked"],
      error: [{ status: "error", error: "domain_reclaimed" }, "Stopped"],
    }
    for (const [name, [update, label]] of Object.entries(states)) {
      const { status, error = null, message = null } = update
      t.db((db) => db.prepare("UPDATE relay_domains SET status = ?, error = ?, message = ?").run(status, error, message))
      await A.reload()
      await row("shop").getByText(label, { exact: true }).waitFor()
      await shot(A, `app-row-${name}`)
      await row("shop").getByRole("button", { name: "Details of bücher.dev" }).click()
      await dialog.getByRole("status").getByText(label, { exact: true }).waitFor()
      const isStopped = !["provisioning_tls", "active"].includes(status)
      assert((await dialog.getByRole("button", { name: "Turn back on" }).count()) === (isStopped ? 1 : 0), `${name} has the wrong actions`)
      await shot(A, `domain-${name}`)
      await A.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
      assert(await focused(row("shop").getByRole("button", { name: "Details of bücher.dev" })), "the focus should return to the row")
    }

    const caaAdvice = dialog.locator("li", { hasText: "Allow the relay's certificate authority" })
    const asDomain = (name) =>
      t.db((db) => db.prepare("UPDATE relay_domains SET domain = ?, status = 'provisioning_tls', error = 'caa_forbidden', message = NULL").run(name))
    asDomain("app.mybrand.dev")
    await A.reload()
    await row("shop").getByRole("button", { name: "Details of app.mybrand.dev" }).click()
    await caaAdvice
      .getByText("Point it at the relay with A or AAAA records instead, then add this one. Or add it to mybrand.dev, if that domain is yours", { exact: false })
      .waitFor()
    assert(await caaAdvice.getByText("app.mybrand.dev", { exact: true }).count(), "the record should be for the domain itself")
    await caaAdvice.scrollIntoViewIfNeeded()
    await shot(A, "domain-caa-cname")
    await A.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    asDomain(domain)

    const serving = "status = 'active', error = NULL, message = NULL, www_status = 'active', www_error = NULL"
    t.db((db) => db.prepare(`UPDATE relay_domains SET ${serving}`).run())
    await A.goto(`${CONSOLE}/settings/admin/relay`)
    await toggle("Let the relay serve public apps").click()
    await alert.getByText("a Workspace Admin has to turn each domain back on by hand", { exact: false }).waitFor()
    await shot(A, "confirm-public-apps-off")
    await alert.getByRole("button", { name: "Stop" }).click()
    await main.getByText("Can't read: the Console, private web apps, public web apps and SSH").waitFor()
    t.db((db) => {
      db.prepare("DELETE FROM relay_certificates WHERE name LIKE '*.%'").run()
      db.prepare("DELETE FROM relay_acme_orders").run()
      const insert = db.prepare("INSERT INTO relay_acme_orders (name, directory_url, started, failures, retry_at, error) VALUES (?, ?, ?, 1, ?, 'unreachable')")
      insert.run("*.demo.apps.test", NO_AUTHORITY, day(0), day(1))
    })
    await A.goto(`${CONSOLE}/w/${workspace}/apps`)
    await row("shop").getByText("No certificate. This server can't reach the certificate authority. Check its internet connection", { exact: false }).waitFor()
    await row("shop").getByRole("button", { name: "Try to get the certificate for shop.demo.apps.test again now" }).waitFor()
    await shot(A, "app-row-no-certificate")
    await row("shop").getByRole("button", { name: "Details of bücher.dev" }).click()
    await dialog.getByText("Then turn the domain back on here.", { exact: false }).waitFor()
    assert(await dialog.getByRole("button", { name: "Turn back on" }).isDisabled(), "turning it back on can't work yet")
    await shot(A, "domain-paused-by-setting")
    await A.keyboard.press("Escape")
    await t.api(A, "PUT", `/api/groups/${group}/members/${bob}`, { isAdmin: true })
    const admin = await open("bob", USER_PW)
    await admin.goto(`${CONSOLE}/w/${workspace}/apps`)
    await admin
      .getByText(/No certificate\. This server can't reach the certificate authority\. hortus tries again .* If this lasts, ask a System Admin\./)
      .waitFor()
    assert((await admin.getByRole("button", { name: "Try to get", exact: false }).count()) === 0, "only System Admins can ask for another attempt")
    await shot(admin, "app-row-no-certificate-workspace-admin")
    await admin.context().close()
    await t.api(A, "PUT", `/api/groups/${group}/members/${bob}`, { isAdmin: false })
    await t.api(A, "PATCH", "/api/admin/relay/settings", { publicApps: true })
    t.db((db) => db.prepare(`UPDATE relay_domains SET ${serving}`).run())
    await A.reload()
    t.db((db) =>
      db
        .prepare(
          "INSERT INTO workspace_services (id, workspace_id, name, image, ports, created, updated) VALUES ('svc_cache', ?, 'cache', 'redis:8', '[6379]', ?, ?)",
        )
        .run(workspace, day(0), day(0)),
    )
    const B = await open("bob", USER_PW)
    await B.evaluate(() => sessionStorage.setItem("pretend", "running"))
    await B.goto(`${CONSOLE}/w/${workspace}/apps`)
    await B.locator("#main").getByRole("link", { name: "bücher.dev" }).waitFor()
    assert((await B.locator("#main").getByRole("button", { name: "Details of bücher.dev" }).count()) === 0, "members shouldn't see the state of the domain")
    const seen = (await t.api(B, "GET", "/api/snapshot")).body
    assert(seen.admin === null && seen.webHosting.relay === null, "members shouldn't get details about the relay")
    await shot(B, "member")
    await B.goto(`${CONSOLE}/settings/admin/relay`)
    await B.getByRole("heading", { level: 1 }).waitFor()
    assert((await B.getByRole("switch", { name: "Use the relay" }).count()) === 0, "only System Admins may open the relay settings")
    await B.goto(`${CONSOLE}/w/${workspace}/ssh`)
    await B.getByRole("switch", { name: "Connect through the relay" }).click()
    await B.getByText("ProxyCommand=", { exact: false }).first().waitFor()
    await shot(B, "ssh-both")
    await B.evaluate(() => sessionStorage.setItem("pretend", "only-relay"))
    await B.reload()
    await B.getByText("SSH reaches this server through its relay", { exact: false }).waitFor()
    await B.getByRole("radio", { name: "OpenSSL" }).check()
    await B.getByText("-CAfile <file>", { exact: false }).first().waitFor()
    await shot(B, "ssh-only-relay")
    await B.goto(`${CONSOLE}/w/${workspace}/services`)
    await B.getByRole("button", { name: "Connect to cache" }).click()
    await B.getByRole("radio", { name: "OpenSSL" }).check()
    await B.getByText(/^ssh -N -L 6379:cache\.service\.hortus:6379 -o ProxyCommand="openssl .* w_\w+@demo\.hortus\.test$/).waitFor()
    await shot(B, "service-only-relay")
    await B.evaluate(() => sessionStorage.removeItem("pretend"))
    await B.reload()
    await B.getByRole("button", { name: "Connect to cache" }).click()
    await B.getByText(/^ssh -N -L 6379:cache\.service\.hortus:6379 -p 2222 w_\w+@ssh\.hortus\.test$/).waitFor()
    await B.getByRole("switch", { name: "Connect through the relay" }).click()
    await B.getByText(/^ssh -N -L 6379:cache\.service\.hortus:6379 -o ProxyCommand="hortus relay ssh %h.*" w_\w+@demo\.hortus\.test$/).waitFor()
    await B.context().close()

    await menu("shop", "Clear cached copies")
    await dialog.getByLabel("Only those under certain paths").check()
    await dialog.getByRole("button", { name: "Clear copies" }).click()
    await dialog.getByText("Add at least one path.").waitFor()
    await dialog.getByLabel("Path to clear").fill("/assets/")
    await dialog.getByText("It can miss copies that were stored under another spelling", { exact: false }).waitFor()
    await shot(A, "clear-copies")
    await dialog.getByRole("button", { name: "Clear copies" }).click()
    await dialog.waitFor({ state: "hidden" })
    await A.getByText("Cached copies cleared", { exact: true }).waitFor()
    const purge = relay.active.received.findLast(({ type }) => type === "CACHE_PURGE")
    assert(JSON.stringify(purge.body).includes('"/assets/"'), `the path should reach the relay: ${JSON.stringify(purge)}`)
    assert(await focused(A.getByRole("button", { name: "Actions for shop" })), "the focus should return to the menu")

    t.db((db) => db.prepare("UPDATE relay_sites SET rejection = 'invalid_host'").run())
    await A.reload()
    await row("shop").getByText("Nobody can reach this app through the relay.", { exact: false }).waitFor()
    await shot(A, "app-row-rejected")
    t.db((db) => db.prepare("UPDATE relay_sites SET rejection = NULL").run())

    relay.onUpgrade = () => "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"
    for (const { socket } of relay.connections) socket.terminate()
    await main.getByText("This server isn't connected to its relay", { exact: true }).waitFor()
    await row("shop").getByText("Not reachable", { exact: true }).waitFor()
    await shot(A, "apps-not-connected")
    relay.onUpgrade = null
    await t.api(A, "POST", "/api/admin/relay/reconnect")
    await main.getByText("This server isn't connected to its relay", { exact: true }).waitFor({ state: "hidden" })

    await menu("shop", "Turn off")
    await alert.getByRole("button", { name: "Turn off" }).click()
    await row("shop").getByText("The app is turned off.", { exact: false }).waitFor()
    await row("shop").getByRole("button", { name: "Details of bücher.dev" }).click()
    await dialog.getByRole("button", { name: "Change" }).click()
    await dialog.getByLabel("Domain", { exact: true }).fill("shop.bücher.dev")
    await dialog.getByRole("button", { name: "Save" }).click()
    await alert.getByRole("heading", { name: "Replace bücher.dev?" }).waitFor()
    await alert.getByRole("button", { name: "Cancel" }).click()
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await dialog.getByRole("button", { name: "Remove" }).click()
    await alert.getByRole("button", { name: "Remove domain" }).click()
    await dialog.waitFor({ state: "hidden" })
    await A.getByText("Domain removed", { exact: true }).waitFor()
    assert((await shop()).relay.customDomain === null, "the domain should be removed")
    assert(await A.evaluate(() => document.activeElement !== document.body), "the focus shouldn't be lost after removing the domain")
  } catch (e) {
    for (const page of browser.contexts().flatMap((context) => context.pages())) console.log(page.url(), await page.locator("body").ariaSnapshot())
    throw e
  } finally {
    await browser.close()
  }
  await t.stopDaemon()
  await relay.stop()
})
