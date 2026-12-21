import { ADMIN_PW, assert, NO_AUTHORITY, run, USER_PW } from "./lib.mjs"
import { CONSOLE, day, giveCertificates, openDirectly, screenshots, startRelay } from "./relay-lib.mjs"
import { seedSession } from "./seed.mjs"

const shot = screenshots("e2e-shots-relay-apps")

await run("relay-apps", async (t) => {
  const { ca, relay, enroll } = await startRelay(t, { plan: "paid", max_web_sites: 3, max_custom_domains: 2 })
  const before = await t.page()
  await t.login(before, "admin", ADMIN_PW)
  const bob = await t.addUser(before, "bob")
  const eventsToPick = async (page, base) => {
    await page.goto(`${base}/settings/notifications`)
    await page.getByRole("button", { name: "Add channel" }).click()
    return page.getByRole("group", { name: "Events" }).innerText()
  }
  assert(!(await eventsToPick(before, t.BASE)).includes("Relay"), "without a Relay there are no events about it")
  const channel = { ownerKind: "user", ownerId: (await t.api(before, "GET", "/api/snapshot")).body.me.id, kind: "webhook", label: "relay pager" }
  const added = await t.api(before, "POST", "/api/notification-channels", { ...channel, url: "https://hooks.example.org/x", events: ["relay_problem"] })
  assert(added.status === 200, `the channel should be saved: ${JSON.stringify(added.body)}`)
  await before.goto(`${t.BASE}/settings/notifications`)
  await before.getByText("Relay problem · sends to hooks.example.org").waitFor()
  await enroll()
  const { cert, browser, open, describe } = await openDirectly(t, ca)
  giveCertificates(t, cert)
  try {
    const A = await open("admin", ADMIN_PW)
    const main = A.locator("#main")
    const alert = A.getByRole("alertdialog")
    const dialog = A.getByRole("dialog")
    const says = (text) => A.getByText(text, { exact: true }).last().waitFor()
    const focused = (locator) => locator.evaluate((element) => element === document.activeElement)
    const snapshot = async (page = A) => (await t.api(page, "GET", "/api/snapshot")).body
    const siteNamed = async (name) => (await snapshot()).webSites.find((site) => site.name === name)
    const isOn = async (...names) => {
      const { webSites } = await snapshot()
      return names.map((name) => webSites.find((site) => site.name === name).enabled).join()
    }
    const { me } = await snapshot()
    const group = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${group}/members/${me.id}`, { isAdmin: true })
    await t.api(A, "PUT", `/api/groups/${group}/members/${bob}`, { isAdmin: false })
    const workspace = (await t.api(A, "POST", "/api/workspaces", { name: "shop", ownerKind: "group", ownerId: group })).body.id
    const add = (name, fields) =>
      t.api(A, "POST", `/api/workspaces/${workspace}/web-sites`, {
        name,
        subdomain: name,
        command: "npm start",
        port: 3000,
        cwd: ".",
        visibility: "public",
        credentialIds: [],
        enabled: true,
        ...fields,
      })
    const rowIn = (page, name) => page.locator("#main li", { has: page.getByRole("button", { name: `Actions for ${name}` }) })
    const row = (name) => rowIn(A, name)
    const menu = async (name, item) => {
      await A.getByRole("button", { name: `Actions for ${name}` }).click()
      await A.getByRole("menuitem", { name: item, exact: true }).click()
    }
    const strip = main.getByRole("group", { name: "Relay limits" })

    const events = await eventsToPick(A, CONSOLE)
    assert(events.includes("Relay problem") && events.includes("Web app refused by the Relay"), `the Relay's events should be there: ${events}`)
    await shot(A, "events")
    await A.goto(`${CONSOLE}/w/${workspace}/apps`)
    await strip.getByText("Published apps: 0 / 3").waitFor()
    await strip.getByText("Custom domains: 0 / 2").waitFor()
    await strip.getByText("Paid plan").waitFor()
    assert(
      (await strip.getByRole("link", { name: "Relay settings" }).getAttribute("href")) === "/settings/admin/relay",
      "the strip should lead to the settings",
    )
    assert((await strip.getByRole("link", { name: "Upgrade plan" }).count()) === 0, "nobody needs a bigger plan yet")
    await main.getByText("Public apps are delivered through the Relay edge", { exact: false }).waitFor()

    await main.getByRole("button", { name: "New web app" }).click()
    await dialog.getByLabel("Name").fill("shop")
    await dialog.getByLabel("Start command").fill("npm start")
    await dialog.getByLabel("Address").fill("shop")
    assert((await dialog.getByText("Edge caching").count()) === 0, "a private app isn't cached at the edge")
    await dialog.getByLabel("Anyone with the link").check()
    await dialog.getByText("its operator can read and change what visitors and the app send each other", { exact: false }).waitFor()
    await dialog.getByLabel("Follow app headers only").check()
    await shot(A, "app-form")
    await dialog.getByRole("button", { name: "Add app" }).click()
    await alert.getByRole("button", { name: "Make public" }).click()
    await dialog.waitFor({ state: "hidden" })
    assert((await siteNamed("shop")).cacheMode === "respect_origin", "the choice of edge caching should be saved")
    await add("wiki", { visibility: "private", port: 3001 })
    await A.evaluate(() => sessionStorage.setItem("pretend", "running"))
    await A.reload()
    await row("shop").getByText("Public · Edge cached", { exact: true }).waitFor()
    await row("shop").getByText("HTTPS ready", { exact: true }).waitFor()
    await row("shop").getByText("· Follows app headers", { exact: false }).waitFor()
    await row("wiki").getByText("Private · Encrypted", { exact: true }).waitFor()
    await row("wiki").getByText("HTTPS ready", { exact: true }).waitFor()
    await strip.getByText("Published apps: 2 / 3").waitFor()
    await shot(A, "apps")

    relay.update("subdomain", "shop.demo.apps.test", { status: "provisioning_tls" })
    await row("shop").getByText("Setting up HTTPS…", { exact: true }).waitFor()
    relay.update("subdomain", "shop.demo.apps.test", { status: "provisioning_tls", error: "acme_failed", message: "The order timed out." })
    await row("shop").getByText("HTTPS error", { exact: true }).waitFor()
    await row("shop").getByText("The Relay says: The order timed out.", { exact: false }).waitFor()
    await main.getByRole("status").getByText("shop: HTTPS error.").waitFor({ state: "attached" })
    assert((await row("shop").getByRole("button", { name: "Retry HTTPS", exact: false }).count()) === 0, "the server can't retry the Relay's certificates")
    await shot(A, "apps-https-error")
    relay.update("subdomain", "shop.demo.apps.test", { status: "active", error: null, message: null })
    await row("shop").getByText("HTTPS ready", { exact: true }).waitFor()

    await menu("shop", "Purge edge cache")
    await dialog.getByLabel("Specific path prefix").check()
    await dialog.getByLabel("Path prefix", { exact: true }).fill("assets")
    assert(await dialog.getByRole("button", { name: "Purge cache" }).isDisabled(), "a prefix has to start with a slash")
    await dialog.getByLabel("Path prefix", { exact: true }).fill("/assets/")
    await shot(A, "purge")
    await dialog.getByRole("button", { name: "Purge cache" }).click()
    await dialog.waitFor({ state: "hidden" })
    await says("Edge cache cleared for /assets/")
    const purge = relay.active.received.findLast(({ type }) => type === "CACHE_PURGE")
    assert(JSON.stringify(purge.body).includes('"/assets/"'), `the path should reach the relay: ${JSON.stringify(purge)}`)
    assert(await focused(A.getByRole("button", { name: "Actions for shop" })), "the focus should return to the menu")

    const shopId = (await siteNamed("shop")).id
    t.db((db) => db.prepare("UPDATE relay_sites SET rejection = 'invalid_host' WHERE site_id = ?").run(shopId))
    await A.reload()
    await row("shop").getByText("Nobody can reach this app through the Relay.", { exact: false }).waitFor()
    t.db((db) => db.prepare("UPDATE relay_sites SET rejection = NULL").run())

    await t.api(A, "PATCH", "/api/admin/relay/settings", { publicApps: false })
    t.db((db) => {
      db.prepare("DELETE FROM relay_certificates WHERE name LIKE '*.%'").run()
      db.prepare("DELETE FROM relay_acme_orders").run()
      const insert = db.prepare("INSERT INTO relay_acme_orders (name, directory_url, started, failures, retry_at, error) VALUES (?, ?, ?, 1, ?, 'unreachable')")
      insert.run("*.demo.apps.test", NO_AUTHORITY, day(0), day(1))
    })
    await A.reload()
    await row("shop").getByText("Public · Encrypted", { exact: true }).waitFor()
    await row("shop").getByText("This server can't reach the certificate authority. Check its internet connection", { exact: false }).waitFor()
    await row("shop").getByRole("button", { name: "Retry HTTPS", exact: false }).waitFor()
    assert((await main.getByText("Custom domains: ", { exact: false }).count()) === 0, "there are no custom domains without the public edge")
    await shot(A, "apps-certificate-failed")
    const B = await open("bob", USER_PW)
    await B.evaluate(() => sessionStorage.setItem("pretend", "running"))
    await t.api(A, "PUT", `/api/groups/${group}/members/${bob}`, { isAdmin: true })
    await B.goto(`${CONSOLE}/w/${workspace}/apps`)
    await rowIn(B, "shop")
      .getByText(/hortus tries again .* If this lasts, ask a System Admin\./)
      .waitFor()
    assert((await B.getByRole("button", { name: "Retry HTTPS", exact: false }).count()) === 0, "only System Admins can ask for another attempt")
    assert((await B.getByRole("link", { name: "Relay settings" }).count()) === 0, "only System Admins have Relay settings")
    await t.api(A, "PUT", `/api/groups/${group}/members/${bob}`, { isAdmin: false })
    await t.api(A, "PATCH", "/api/admin/relay/settings", { publicApps: true })
    giveCertificates(t, cert)
    t.db((db) => db.prepare("DELETE FROM relay_acme_orders").run())
    await A.reload()

    await add("blog", { port: 3002, cacheMode: "bypass" })
    await row("blog").getByText("Public · Edge", { exact: true }).waitFor()
    await strip.getByText("Published apps: 3 / 3").waitFor()
    assert((await strip.getByRole("link", { name: "Upgrade plan" }).getAttribute("href")) === "https://relay.test/plans", "a full plan can be upgraded")
    await shot(A, "apps-full")

    const fill = async (name, port) => {
      await main.getByRole("button", { name: "New web app" }).click()
      await dialog.getByLabel("Name").fill(name)
      await dialog.getByLabel("Start command").fill("npm start")
      await dialog.getByLabel("Port").fill(String(port))
      await dialog.getByText("Published app limit reached (3 of 3 · Paid plan)", { exact: true }).waitFor()
    }
    await fill("draft", 3003)
    await dialog.getByRole("switch", { name: "Start it now" }).click()
    await dialog.getByText("Published app limit reached", { exact: false }).waitFor({ state: "hidden" })
    await dialog.getByRole("switch", { name: "Start it now" }).click()
    await dialog.getByText("Published app limit reached", { exact: false }).scrollIntoViewIfNeeded()
    await shot(A, "app-form-full")
    await dialog.getByRole("region", { name: "Published app limit" }).getByRole("button", { name: "Save as turned off" }).click()
    await dialog.waitFor({ state: "hidden" })
    await says("App saved as turned off")
    assert((await isOn("draft", "shop", "wiki", "blog")) === "false,true,true,true", "saving as turned off shouldn't touch other apps")

    await fill("status", 3004)
    await dialog.getByRole("radio", { name: "blog", exact: false }).check()
    await dialog.getByRole("button", { name: "Swap & start" }).click()
    await dialog.waitFor({ state: "hidden" })
    await says("Swapped active app — starting now…")
    assert((await isOn("status", "blog", "shop", "wiki")) === "true,false,true,true", "the chosen app should be turned off in exchange")

    await menu("draft", "Turn on")
    await dialog.getByRole("heading", { name: "Published app limit reached (3 of 3)" }).waitFor()
    await shot(A, "swap")
    await dialog.getByRole("radio", { name: "status", exact: false }).check()
    await dialog.getByRole("button", { name: "Swap & turn on" }).click()
    await dialog.waitFor({ state: "hidden" })
    await says("Swapped active app — draft is starting…")
    assert((await isOn("draft", "status", "shop", "wiki")) === "true,false,true,true", "the swap should turn on draft and turn off status")
    assert(await focused(A.getByRole("button", { name: "Actions for draft" })), "the focus should return to the menu")
    await menu("draft", "Edit")
    assert((await dialog.getByText("Published app limit reached", { exact: false }).count()) === 0, "an app that is on already has its place")
    await dialog.getByRole("button", { name: "Cancel" }).click()
    for (const name of ["blog", "status"]) await t.api(A, "DELETE", `/api/web-sites/${(await siteNamed(name)).id}`)

    const args = { name: "report", command: "python3 -m http.server $PORT", port: 8000, visibility: "private", reason: "So the team can read the report." }
    const asked = { name: "report", subdomain: "", command: args.command, port: 8000, cwd: ".", visibility: "private", credentialIds: [], fromMode: "plan" }
    const ask = (id, port) =>
      t.db((db) =>
        seedSession(db, {
          id,
          workspaceId: workspace,
          userId: bob,
          title: "Host the report",
          status: "awaiting_approval",
          events: [
            ["plan", "user_msg", { text: "Host the report", userId: bob, attachmentIds: [] }],
            ["plan", "tool_call", { callId: "w1", name: "request_web_site", args }],
          ],
          approval: {
            kind: "web_site_register",
            payload: { callId: "w1", reason: args.reason, site: { ...asked, name: id.slice(2), port }, review: { warnings: [], taintedOrigin: false } },
          },
        }),
      )
    const cardIn = (page) => page.locator("#main section", { has: page.getByRole("heading", { name: "Request to host a web app" }) })
    const card = cardIn(A)
    ask("s_report", 8000)
    ask("s_poll", 8001)
    await B.goto(`${CONSOLE}/w/${workspace}/s/s_report`)
    await cardIn(B).getByText("Published app limit reached (3 of 3 · Paid plan)", { exact: true }).waitFor()
    assert(await cardIn(B).getByRole("button", { name: "Approve as turned off" }).isDisabled(), "a member can't approve an app")
    await A.goto(`${CONSOLE}/w/${workspace}/s/s_report`)
    await card.getByText("Published app limit reached (3 of 3 · Paid plan)", { exact: true }).waitFor()
    assert((await card.getByText("Approving starts the app right away.", { exact: false }).count()) === 0, "at the limit, approving doesn't just start the app")
    await shot(A, "request-full")
    await card.getByLabel("Anyone with the link").check()
    await card.getByLabel("No edge cache").check()
    await card.getByRole("button", { name: "Approve as turned off" }).click()
    await alert.getByRole("button", { name: "Make public" }).click()
    await says("Approved and saved as turned off.")
    await card.getByText(/Approved as turned off, with changes by admin/).waitFor()
    const report = await siteNamed("report")
    assert(!report.enabled && report.cacheMode === "bypass", `the app should be saved as it was approved: ${JSON.stringify(report)}`)
    await card.getByRole("button", { name: "Request to host a web app", exact: false }).click()
    await card.getByText("Saved as turned off, so it didn't start").waitFor()
    await card.getByText("No edge cache").waitFor()
    await shot(A, "request-decided")
    await A.goto(`${CONSOLE}/w/${workspace}/s/s_poll`)
    const swapWith = card.getByLabel("App to turn off on swap:")
    await swapWith.selectOption({ label: "shop (shop)" })
    await t.api(A, "POST", `/api/web-sites/${report.id}/enabled`, { enabled: true, swapSiteId: shopId })
    await card.getByRole("status").getByText("The selected app isn't active anymore. Choose another one to turn off.").waitFor()
    assert((await swapWith.inputValue()) === "", "no other app should be selected in its place")
    assert(await card.getByRole("button", { name: "Approve & swap" }).isDisabled(), "approving with a swap needs a new choice")
    await t.api(A, "POST", `/api/web-sites/${shopId}/enabled`, { enabled: true, swapSiteId: report.id })
    await swapWith.selectOption({ label: "draft (shop)" })
    await card.getByRole("button", { name: "Approve & swap" }).click()
    await says("Approved and swapped. The app is starting.")
    assert((await isOn("poll", "draft", "shop", "wiki")) === "true,false,true,true", "approving should swap the chosen app")

    await A.goto(`${CONSOLE}/w/${workspace}/apps`)
    for (const [name, domain] of [
      ["shop", "shop.dev"],
      ["wiki", "wiki.dev"],
    ]) {
      const { id, ...spec } = await siteNamed(name)
      await t.api(A, "PUT", `/api/web-sites/${id}`, { ...spec, visibility: "public" })
      const saved = await t.api(A, "PUT", `/api/web-sites/${id}/domain`, { domain, wwwRedirect: false })
      assert(saved.body.ok, `saving ${domain} failed: ${JSON.stringify(saved.body)}`)
    }
    await strip.getByText("Custom domains: 2 / 2").waitFor()
    await shot(A, "apps-domains-full")
    relay.changePolicy({ custom_domains_allowed: false, plan: "free", max_web_sites: 1 })
    await strip.getByText("Custom domains: 0 / 0 (Free)").waitFor()
    await strip.getByText("Published apps: 1 / 1").waitFor()
    await main.getByText("Paused because the Relay published app limit was reached.", { exact: false }).first().waitFor()
    assert((await main.getByRole("button", { name: "Re-enable paused", exact: false }).count()) === 0, "there is no space for the paused apps yet")
    await shot(A, "apps-free-plan")
    relay.changePolicy({ custom_domains_allowed: true, plan: "paid", max_web_sites: 3 })
    await main.getByText("2 paused apps can be turned back on", { exact: true }).waitFor()
    await shot(A, "apps-space-again")
    await main.getByRole("button", { name: "Re-enable paused apps" }).click()
    await says("Turned on 2 apps")
    assert(await focused(strip), "the focus should go to the limits when the button goes away")
    await main.getByText(/paused custom domains? can be re-activated/).waitFor()
    await main.getByRole("button", { name: /Re-activate custom domains?/ }).click()
    await says(/Re-activated \d custom domains?/)
    await strip.getByText("Custom domains: 2 / 2").waitFor()
    assert((await isOn("poll", "shop", "wiki")) === "true,true,true", "the paused apps should be back on")

    relay.changePolicy({ allow_public_sites: false, grace_until: day(3) })
    await main.getByText("Relay billing grace period ends in 3 d", { exact: true }).waitFor()
    await main.getByRole("link", { name: "Update billing" }).waitFor()
    await row("shop").getByText("Public apps require account verification on your Relay", { exact: false }).waitFor()
    await shot(A, "apps-unverified")
    await menu("shop", "Turn on")
    await A.locator("[data-slot=toast], [role=status], [role=alert]")
      .getByText("Public apps require account verification on your Relay", { exact: false })
      .first()
      .waitFor()
    assert((await isOn("shop")) === "false", "an app that the Relay would refuse shouldn't be turned on")
    await menu("shop", "Edit")
    await dialog.getByRole("switch", { name: "Turned on" }).click()
    await dialog.getByText("Relay account verification required for public apps", { exact: true }).waitFor()
    assert(await dialog.getByRole("button", { name: "Save" }).isDisabled(), "a public app can't be turned on without verification")
    await dialog.getByText("Relay account verification required for public apps", { exact: true }).scrollIntoViewIfNeeded()
    await shot(A, "app-form-unverified")
    await dialog.getByRole("button", { name: "Switch to Private" }).click()
    await dialog.getByText("Custom domain shop.dev stays paused while Private", { exact: true }).waitFor()
    await dialog.getByRole("button", { name: "Save" }).click()
    await dialog.waitFor({ state: "hidden" })
    assert((await isOn("shop")) === "true", "a private app doesn't need verification")
    relay.changePolicy({ allow_public_sites: true, grace_until: undefined })

    await B.goto(`${CONSOLE}/w/${workspace}/apps`)
    await B.getByText("Only Workspace Admins can add, change, or turn off apps and manage custom domains.", { exact: false }).waitFor()
    await B.getByRole("group", { name: "Relay limits" }).getByText("Paid plan").waitFor()
    const seen = await snapshot(B)
    assert(seen.admin === null && !JSON.stringify(seen).includes(relay.endpoint), "members shouldn't get details about the relay")
    await B.getByRole("button", { name: "Actions for shop" }).click()
    const offered = await B.getByRole("menuitem").allInnerTexts()
    assert(offered.join() === "Open,Restart app", `members should only open and restart apps: ${offered}`)
    await B.keyboard.press("Escape")
    await shot(B, "member")
    await B.context().close()

    relay.onUpgrade = () => "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"
    for (const { socket } of relay.connections) socket.terminate()
    await main.getByText("This server isn't connected to its Relay", { exact: true }).waitFor()
    await A.getByRole("button", { name: "Actions for poll" }).click()
    assert((await A.getByRole("menuitem", { name: "Purge edge cache" }).count()) === 0, "a private app has no edge cache")
    await A.keyboard.press("Escape")
    await shot(A, "apps-not-connected")
  } catch (e) {
    await describe()
    throw e
  } finally {
    await browser.close()
  }
  await t.stopDaemon()
  await relay.stop()
})
