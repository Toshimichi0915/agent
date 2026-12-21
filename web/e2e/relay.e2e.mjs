import { hostApps } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run, watchScreen } from "./lib.mjs"

const VISITOR = "203.0.113.7"
const DASH = "https://dash.demo.apps.test"
const SHOP = "https://shop.demo.apps.test"
const DOMAIN = "mybrand.com"

await run(
  "relay",
  async (t) => {
    const { relay, visitors } = t.internet
    const issuerOf = async (response) => (await response.securityDetails()).issuer
    const seenBy = async (page) => JSON.parse(await page.locator("pre").textContent())
    const overWebSocket = (page) =>
      page.evaluate(
        () =>
          new Promise((resolve) => {
            const socket = new WebSocket(`wss://${location.host}/live`)
            socket.onmessage = ({ data }) => resolve(data)
            socket.onclose = () => resolve("it closed without a message")
          }),
      )

    const A = await t.page()
    const opened = await A.goto(`${t.BASE}/login`)
    assert((await issuerOf(opened)) === "Fake Intermediate", "the Console should have hortus's own certificate")
    await t.login(A, "admin", ADMIN_PW)
    await A.goto(`${t.BASE}/settings/security`)
    await A.getByText(`${VISITOR} · signed in`, { exact: false }).waitFor()

    const B = await t.page()
    visitors.address = "198.51.100.23"
    await t.login(B, "admin", ADMIN_PW)
    await A.getByText("198.51.100.23 · signed in", { exact: false }).waitFor()
    visitors.address = VISITOR
    await hostApps(t, B, "Storefront", [
      { name: "dash", port: 3000 },
      { name: "shop", port: 3001, visibility: "public" },
    ])
    await B.context().close()
    await A.getByRole("button", { name: "Storefront" }).waitFor()

    const P = await t.page()
    await P.goto(`${DASH}/reports?week=3`)
    await P.waitForURL((u) => u.pathname === "/login")
    await P.getByText("Sign in to open the web app").waitFor()
    await P.getByLabel("Username").fill("admin")
    await P.getByLabel("Password").fill(ADMIN_PW)
    await P.getByRole("button", { name: "Sign in", exact: true }).click()
    await P.waitForURL(`${DASH}/reports?week=3`)
    await P.getByRole("heading", { name: "Hello from dash" }).waitFor()
    const asked = await seenBy(P)
    assert(
      asked.headers["x-forwarded-for"] === VISITOR && asked.headers["x-forwarded-proto"] === "https",
      `the app should see the visitor: ${JSON.stringify(asked)}`,
    )
    assert(!asked.headers.cookie, "the app shouldn't see the sign-in")
    assert((await overWebSocket(P)) === "Hello from dash", "a WebSocket should reach the private app")
    assert((await issuerOf(await P.reload())) === "Fake Intermediate", "a private app should have hortus's own certificate")
    await P.context().close()

    const V = await t.page()
    assert((await issuerOf(await V.goto(SHOP))) === "Fake Relay CA", "a public app should have the relay's certificate")
    const bought = await V.evaluate(async () => (await fetch("/buy", { method: "POST", body: "x".repeat(300_000) })).text())
    assert(bought.includes("Hello from shop") && bought.includes("x".repeat(300_000)), "a large upload should reach the public app whole")
    assert((await seenBy(V)).headers["x-forwarded-for"] === VISITOR, "a public app should see the visitor's address")
    assert((await overWebSocket(V)) === "Hello from shop", "a WebSocket should reach the public app")

    const dialog = A.getByRole("dialog")
    await A.getByRole("link", { name: "Web apps" }).first().click()
    await A.getByRole("button", { name: "Actions for shop" }).click()
    await A.getByRole("menuitem", { name: "Custom domain…" }).click()
    await dialog.getByLabel("Domain name").fill(DOMAIN)
    await dialog.getByRole("switch", { name: `Redirect www.${DOMAIN}` }).click()
    await dialog.getByRole("button", { name: "Save custom domain" }).click()
    await dialog.getByText("Waiting for DNS", { exact: true }).first().waitFor()
    const { txt } = (await t.api(A, "GET", "/api/snapshot")).body.webSites.find(({ name }) => name === "shop").relay.customDomain.dns
    for (const name of [DOMAIN, `www.${DOMAIN}`]) relay.dns.set(name, { cname: relay.policy.edge_dns_targets.cname_target })
    relay.dns.set(txt.name, { txt: [txt.value] })
    await dialog.getByRole("button", { name: "Verify DNS now" }).click()
    await dialog.getByRole("status").getByText(`${DOMAIN}: HTTPS active. www.${DOMAIN}: Redirecting.`).waitFor({ state: "attached" })
    await dialog.getByRole("button", { name: "Done" }).click()
    await V.goto(`https://www.${DOMAIN}/summer?sale=1`)
    assert(V.url() === `https://${DOMAIN}/summer?sale=1`, `the www address should lead to the domain, not ${V.url()}`)
    assert((await seenBy(V)).headers.host === DOMAIN, "the app should see the custom domain")

    const { id, name, subdomain, command, port, cwd } = (await t.api(A, "GET", "/api/snapshot")).body.webSites.find(({ name }) => name === "shop")
    const changed = await t.api(A, "PUT", `/api/web-sites/${id}`, {
      name,
      subdomain,
      command,
      port,
      cwd,
      visibility: "private",
      credentialIds: [],
      enabled: true,
    })
    assert(changed.status === 200, `the app should be private now: ${JSON.stringify(changed)}`)
    await V.goto(SHOP)
    await V.waitForURL(`${t.BASE}/login?**`)

    await A.goto(`${t.BASE}/settings/credentials`)
    await A.getByRole("button", { name: "Capture sign-in" }).click()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
    const canvas = dialog.locator("canvas")
    await canvas.waitFor({ timeout: 60_000 })
    await dialog.getByText(/Connecting to the browser|Reconnecting/).waitFor({ state: "hidden", timeout: 30_000 })
    const { changed: changedPixels, settle } = watchScreen(canvas)
    await settle()
    let typed = 0
    for (let i = 0; i < 5 && typed < 1000; i++) {
      await canvas.click()
      await A.keyboard.press("Control+l")
      await A.keyboard.type("typed through the relay")
      typed = await changedPixels(1000)
    }
    assert(typed >= 1000, `the sign-in browser should show what is typed, but only ${typed} pixels changed`)
  },
  { relay: true, vm: true },
)
