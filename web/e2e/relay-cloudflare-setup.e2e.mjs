import { EDGE_TARGETS } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { CONSOLE, giveCertificates, openDirectly, screenshots, startRelay } from "./relay-lib.mjs"

const DOMAIN = "mybrand.dev"
const TOKEN = "cfut_example-token-0001"
const shot = screenshots("e2e-shots-relay-cloudflare")

await run("relay-cloudflare-setup", async (t) => {
  const { ca, relay, enroll } = await startRelay(t, { plan: "paid", max_web_sites: 6, max_custom_domains: 2 })
  const before = await t.page()
  await t.login(before, "admin", ADMIN_PW)
  await enroll()
  const { cert, browser, open, describe } = await openDirectly(t, ca)
  giveCertificates(t, cert)
  try {
    const A = await open("admin", ADMIN_PW)
    const alert = A.getByRole("alertdialog")
    const panel = A.getByRole("dialog", { name: /Custom domain/ })
    const setup = A.getByRole("dialog", { name: /Set up with Cloudflare|Review DNS changes|Records are already correct|DNS setup finished/ })
    const button = (name, within = setup) => within.getByRole("button", { name, exact: true })
    const isFocused = (locator) => locator.and(A.locator(":focus")).waitFor()
    const snapshot = async () => (await t.api(A, "GET", "/api/snapshot")).body
    const site = async () => (await snapshot()).webSites[0]
    const { me } = await snapshot()
    const { id: workspace } = (await t.api(A, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId: me.id })).body
    const app = { name: "shop", subdomain: "shop", command: "npm start", port: 3000, cwd: ".", visibility: "public", credentialIds: [], enabled: true }
    await t.api(A, "POST", `/api/workspaces/${workspace}/web-sites`, app)

    await A.goto(`${CONSOLE}/w/${workspace}/apps`)
    await A.getByRole("button", { name: "Custom domain for shop" }).click()
    const typed = panel.getByLabel("Domain name")
    await typed.fill(DOMAIN)
    await panel.getByText("Save your domain above first.", { exact: false }).waitFor()
    assert(await button("Set up with Cloudflare", panel).isDisabled(), "the domain has to be saved first")
    await panel.getByRole("switch").click()
    await button("Save custom domain", panel).click()
    await panel.getByText("Let hortus add the records for you with a one-time API token.", { exact: false }).waitFor()

    const { id, relay: routing } = await site()
    const { txt } = routing.customDomain.dns
    const record = (type, name, content, proxied = false) => ({ type, name, content, proxied })
    const old = record("A", DOMAIN, "203.0.113.7", true)
    const late = record("AAAA", DOMAIN, "2001:db8:99::7")
    const create = [record("TXT", txt.name, txt.value), record("CNAME", DOMAIN, EDGE_TARGETS.cname_target), record("CNAME", `www.${DOMAIN}`, DOMAIN)]
    const plan = { zoneName: DOMAIN, keep: [], remove: [old], create, hash: "first" }
    const changed = { ...plan, remove: [old, late], hash: "second" }
    const refuse = (status, code, message, details) => ({ status, json: { error: { code, message, details } } })
    const asked = []
    const answers = []
    await A.route(`**/api/web-sites/${id}/domain/cloudflare/*`, async (route) => {
      asked.push({ step: route.request().url().split("/").at(-1), ...route.request().postDataJSON() })
      const answer = answers.shift()
      await route.fulfill(typeof answer === "function" ? await answer() : answer)
    })

    await button("Set up with Cloudflare", panel).click()
    await setup.getByRole("heading", { name: "Set up with Cloudflare" }).waitFor()
    const link = new URL(await setup.getByRole("link", { name: "Create token in Cloudflare" }).getAttribute("href"))
    assert(JSON.parse(link.searchParams.get("permissionGroupKeys")).length === 2, "the link should select both permissions")
    assert(await button("Review changes").isDisabled(), "a token is needed")
    await shot(A, "token")

    answers.push(refuse(409, "cloudflare_no_zone", "This token can't see an active Cloudflare zone for mybrand.dev."))
    await setup.getByLabel("2. Paste the token").fill(TOKEN)
    await button("Review changes").click()
    await isFocused(setup.getByRole("alert"))
    await setup.getByText("No DNS records were changed.", { exact: false }).waitFor()
    await shot(A, "no-zone")

    answers.push({ json: plan })
    await button("Review changes").click()
    await isFocused(setup.getByRole("heading", { name: "Review DNS changes" }))
    await setup.getByText("This can take a current website offline", { exact: true }).waitFor()
    await setup.getByRole("list", { name: "Delete 1 record" }).getByText("203.0.113.7", { exact: true }).waitFor()
    assert((await setup.getByRole("list", { name: "Add 3 records" }).getByRole("listitem").count()) === 3, "every new record should be listed")
    await shot(A, "review")

    answers.push(refuse(409, "cloudflare_plan_changed", "The DNS records changed after you reviewed them.", { plan: changed }))
    await button("Delete 1 and add 3").click()
    await isFocused(setup.getByRole("alert"))
    await setup.getByText("so hortus didn't change anything.", { exact: false }).waitFor()
    await shot(A, "changed")

    answers.push(refuse(504, "cloudflare_outcome_unknown", "Cloudflare didn't confirm the changes."))
    await button("Delete 2 and add 3").click()
    await setup.getByText("The result is unknown", { exact: true }).waitFor()
    await A.keyboard.press("Escape")
    assert(await setup.isVisible(), "Escape shouldn't lose the only copy of records that may be deleted")
    await shot(A, "unknown")

    answers.push({ json: { ...plan, remove: [], keep: create.slice(0, 1), create: create.slice(1), hash: "third" } })
    await button("Check current records").click()
    await setup.getByRole("list", { name: "Deleted 2 records" }).waitFor()
    await shot(A, "deleted-earlier")

    answers.push(async () => {
      relay.dns.set(txt.name, { txt: [txt.value] })
      for (const name of [DOMAIN, `www.${DOMAIN}`]) relay.dns.set(name, { a: EDGE_TARGETS.ipv4, aaaa: EDGE_TARGETS.ipv6 })
      const { status } = await t.api(A, "POST", `/api/web-sites/${id}/domain/check`)
      assert(status === 200, "the DNS check should run")
      return { json: { plan: { ...plan, remove: [], create: create.slice(1), hash: "third" }, checkProblem: null } }
    })
    await button("Add 2 records").click()
    await isFocused(setup.getByRole("heading", { name: "DNS setup finished" }))
    await setup.getByText(`${DOMAIN} is live with HTTPS`, { exact: true }).waitFor()
    await setup.getByRole("list", { name: "Deleted 2 records" }).waitFor()
    await shot(A, "done")
    await button("Done").click()
    await isFocused(button("Set up with Cloudflare", panel))
    assert(
      asked.every(({ token }) => token === TOKEN),
      "every request carries the token",
    )
    assert(
      asked
        .filter(({ step }) => step === "apply")
        .map(({ planHash }) => planHash)
        .join() === "first,second,third",
      "the reviewed plan is applied",
    )
    await button("Set up with Cloudflare", panel).click()
    assert((await setup.getByLabel("2. Paste the token").inputValue()) === "", "the token should be forgotten")
    await A.waitForTimeout(200)
    await A.keyboard.press("Escape")
    await setup.waitFor({ state: "hidden" })
    assert(await panel.isVisible(), "only the setup should close")

    const reminder = panel.getByRole("group", { name: "Old DNS records to delete" })
    const oldNames = () => reminder.getByRole("listitem").locator(".font-mono").allTextContents()
    await panel.getByRole("switch").click()
    await button("Update domain", panel).click()
    await isFocused(reminder)
    assert((await oldNames()).join() === `www.${DOMAIN}`, "only the record of www is left over")
    await button("Dismiss", reminder).click()
    await isFocused(button("Done", panel))
    await button("Pause domain", panel).click()
    await alert.getByRole("button", { name: "Pause domain" }).click()
    await panel.getByText("Activate this domain first.", { exact: false }).waitFor()
    await button("Activate", panel).click()
    await button("Set up with Cloudflare", panel).waitFor()
    await button("Remove", panel).click()
    await alert.getByRole("button", { name: "Remove domain" }).click()
    await isFocused(reminder)
    assert((await oldNames()).join() === `${txt.name},${DOMAIN}`, "the records of the removed domain should be listed")
    await shot(A, "removed")
  } catch (e) {
    await describe()
    throw e
  } finally {
    await browser.close()
  }
  await t.stopDaemon()
  await relay.stop()
})
