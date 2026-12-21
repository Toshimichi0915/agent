import { addApp } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { screenshots } from "./relay-lib.mjs"
import { seedSession } from "./seed.mjs"

const check = screenshots("relay-change-request")

run(
  "relay-change-request",
  async (t) => {
    t.internet.relay.changePolicy({ max_web_sites: 1 })
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    const snapshot = async () => (await t.api(page, "GET", "/api/snapshot")).body
    const { id: userId } = (await snapshot()).me
    const { id: workspaceId } = (await t.api(page, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId: userId })).body
    await addApp(t, page, workspaceId, { name: "store", port: 3001 })
    await addApp(t, page, workspaceId, { name: "draft", port: 3002, enabled: false })
    const siteNamed = async (name) => (await snapshot()).webSites.find((site) => site.name === name)
    const ask = async (session, change) => {
      const { id, name, subdomain, command, port, cwd, visibility, credentialIds, cacheMode, enabled } = await siteNamed("draft")
      const before = { name, subdomain, command, port, cwd, visibility, credentialIds, cacheMode, enabled }
      const { revision } = t.db((db) => db.prepare("SELECT revision FROM workspace_web_sites WHERE id = ?").get(id))
      const site = { ...before, ...change, fromMode: "plan", target: { id, revision, before } }
      const payload = { callId: "c1", reason: "The team asked for it.", site, review: { warnings: [], taintedOrigin: false } }
      const events = [["plan", "user_msg", { text: "Change it", userId, attachmentIds: [] }]]
      const seed = { id: session, workspaceId, userId, title: session, status: "awaiting_approval", events, approval: { kind: "web_site_update", payload } }
      t.db((db) => seedSession(db, seed))
      await page.goto(`${t.BASE}/w/${workspaceId}/s/${session}`)
      return page.locator("#main section", { has: page.getByRole("heading", { name: "Request to change a web app" }) })
    }

    let card = await ask("s_on", { enabled: true })
    const swap = card.getByRole("button", { name: "Approve & swap" })
    const plain = card.getByRole("button", { name: "Approve change" })
    await card.getByText("Published app limit reached (1 of 1", { exact: false }).waitFor()
    await check(page, "limit")
    const choice = card.getByLabel("App to turn off on swap:")
    assert((await choice.locator("option:checked").innerText()).startsWith("store"), "the only active app should be chosen")
    assert((await plain.count()) === 0, "a plain approval would be refused, so it shouldn't be offered")
    await card.getByText("Edit settings before approving").click()
    await card.getByRole("switch", { name: "Turned on" }).click()
    await plain.waitFor()
    assert((await choice.count()) === 0, "no other app has to go while this one stays off")
    await card.getByRole("switch", { name: "Turned on" }).click()
    await swap.click()
    await page.getByText("Approved and swapped. The app is starting.", { exact: true }).waitFor()
    const states = [(await siteNamed("draft")).enabled, (await siteNamed("store")).enabled]
    assert(states[0] && !states[1], `the change should have swapped the apps, but draft and store are ${states}`)

    t.internet.relay.changePolicy({ allow_public_sites: false })
    await page.waitForFunction(async () => !(await (await fetch("/api/snapshot")).json()).webHosting.relay.plan.publicApps)
    card = await ask("s_public", { visibility: "public" })
    await card.getByText("fix the problem under Who can open it first", { exact: false }).waitFor()
    assert(await plain.isDisabled(), "the relay would refuse a public app, so approving should wait")
    await check(page, "unverified")
    await card.getByRole("button", { name: "Switch to Private" }).click()
    await card.getByText("approving changes nothing", { exact: false }).waitFor()
    assert(await plain.isEnabled(), "a private app is fine")
  },
  { relay: true },
)
