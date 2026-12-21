import { EDGE_TARGETS } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

const DOMAIN = "mybrand.dev"

await run(
  "relay-paused-domain",
  async (t) => {
    const { relay } = t.internet
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    const snapshot = async () => (await t.api(page, "GET", "/api/snapshot")).body
    const { me } = await snapshot()
    const { id } = (await t.api(page, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId: me.id })).body
    const app = { name: "shop", subdomain: "shop", port: 3000, visibility: "public", command: "true", cwd: ".", credentialIds: [], enabled: true }
    await t.api(page, "POST", `/api/workspaces/${id}/web-sites`, app)
    const site = async () => (await snapshot()).webSites[0]
    await t.api(page, "PUT", `/api/web-sites/${(await site()).id}/domain`, { domain: DOMAIN, wwwRedirect: false })
    const { txt } = (await site()).relay.customDomain.dns
    relay.dns.set(txt.name, { txt: [txt.value] })
    relay.dns.set(DOMAIN, { cname: EDGE_TARGETS.cname_target })

    await page.goto(`${t.BASE}/w/${id}/apps`)
    await page.getByRole("button", { name: "Domain of shop" }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("button", { name: "Verify DNS now" }).click()
    await dialog.getByRole("status").getByText(`${DOMAIN}: HTTPS active.`).waitFor({ state: "attached" })

    await t.api(page, "PATCH", "/api/admin/relay/settings", { publicApps: false })
    await dialog.getByText("Paused — your app stays online at its default address").waitFor()
    assert((await dialog.getByRole("button", { name: "Activate domain" }).count()) === 0, "activating the domain would be refused while the setting is off")
    const says = await dialog.innerText()
    const wrong = [
      [/for a while/, "the pause lasts until a System Admin changes the setting"],
      [/checks again by itself every few minutes/, "the relay doesn't check a paused domain"],
    ].filter(([text]) => text.test(says))
    assert(wrong.length === 0, `${wrong.map(([text, why]) => `${text} is wrong, because ${why}`).join("\n  ")}\n\n${says}`)
  },
  { relay: true },
)
