import { EDGE_TARGETS } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

const DOMAIN = "mybrand.dev"

await run(
  "relay-cname-only-target",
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
    const record = dialog.getByRole("list", { name: "DNS records" }).getByText(EDGE_TARGETS.ipv4[0], { exact: true })
    await record.waitFor()

    relay.changePolicy({ edge_dns_targets: { cname_target: EDGE_TARGETS.cname_target } })
    await record.waitFor({ state: "hidden" })
    const says = await dialog.innerText()
    assert(says.includes("HTTPS active"), `the domain should still work:\n${says}`)
    assert(!/Unexpected IPs|Domain check issue/.test(says), `a CNAME record to the relay shouldn't be called wrong when the relay gives no addresses:\n${says}`)
  },
  { relay: true },
)
