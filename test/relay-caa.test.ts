import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { caaRecords } from "../src/daemon/relay/caa.ts"
import { acceptAcmeTerms, beginEnrollment, completeEnrollment, saveAcmeAccountUrl, savePolicy } from "../src/daemon/relay/store.ts"
import { authorityFor } from "./acme-helpers.ts"
import type { FakeAcme } from "./fake-acme.ts"
import { addWebSite, testContext, world } from "./helpers.ts"

const ACCOUNT = "https://ca.test/account/7"
const OWN = `ca.test; accounturi=${ACCOUNT}`
const RELAYS = "relay-ca.test; accounturi=https://relay-ca.test/account/1"
const TARGETS = { cname_target: null, ipv4: [], ipv6: [], acme_account_uri: "https://relay-ca.test/account/1", caa_identities: ["relay-ca.test"] }

async function enrolled(configure: (ctx: Ctx) => void = () => {}): Promise<{ ctx: Ctx; acme: FakeAcme }> {
  const ctx = testContext()
  ctx.config.console.base_url = "https://demo.hortus.me"
  ctx.config.web.base_domain = "demo.hortus.app"
  const names = { instanceId: "demo", consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app" }
  completeEnrollment(ctx, beginEnrollment(ctx, "relay.example.net", null), { ...names, policy: { edge_dns_targets: TARGETS } })
  const { acme } = await authorityFor(ctx, { txt: () => [], open: () => expect.fail("nothing is validated here") })
  acceptAcmeTerms(ctx)
  saveAcmeAccountUrl(ctx, ACCOUNT)
  configure(ctx)
  return { ctx, acme }
}

const printed = async (ctx: Ctx) => (await caaRecords(ctx)).records.map(({ name, tag, value }) => `${name} ${tag} ${value}`)
const CONSOLE = `demo.hortus.me issue ${OWN}`
const APPS = [`demo.hortus.app issuewild ${OWN}`, `demo.hortus.app issue ${OWN}`]

function addDomain(ctx: Ctx, domain: string): void {
  const { teamWs } = world(ctx)
  const site = addWebSite(ctx, teamWs, { subdomain: "blog", visibility: "public" })
  ctx.db.run("INSERT INTO relay_domains (site_id, domain, status) VALUES (?, ?, 'active')", site, domain)
}

test("the Console and the web apps' domain are limited to this server's account, and to the relay's for public web apps", async () => {
  const { ctx } = await enrolled()
  expect(await caaRecords(ctx)).toMatchObject({ unknownRelayAuthority: false })
  expect(await printed(ctx)).toEqual([CONSOLE, ...APPS, `demo.hortus.app issue ${RELAYS}`])
})

test("a custom domain is limited to the relay's account", async () => {
  const { ctx } = await enrolled((ctx) => addDomain(ctx, "www.example.org"))
  expect((await printed(ctx)).at(-1)).toBe(`www.example.org issue ${RELAYS}`)
})

test.each(["demo.hortus.app", "shop.demo.hortus.app"])("the custom domain %s, at or under the web apps' domain, adds no record", async (domain) => {
  const { ctx } = await enrolled((ctx) => addDomain(ctx, domain))
  expect(await printed(ctx)).toEqual([CONSOLE, ...APPS, `demo.hortus.app issue ${RELAYS}`])
})

test("the relay gets no records when public web apps don't go through its edge", async () => {
  const { ctx } = await enrolled((ctx) => void (ctx.config.relay.l7_public_edge = false))
  expect(await caaRecords(ctx)).toMatchObject({ unknownRelayAuthority: false })
  expect(await printed(ctx)).toEqual([CONSOLE, ...APPS])
})

test("single certificates instead of a wildcard need the same records", async () => {
  const { ctx } = await enrolled((ctx) => void (ctx.config.relay.acme.prefer_dns01_wildcard = false))
  expect((await printed(ctx)).slice(0, 3)).toEqual([CONSOLE, ...APPS])
})

test("without a domain for web apps only the Console gets a record", async () => {
  const { ctx } = await enrolled((ctx) => void (ctx.config.web.base_domain = null))
  expect(await printed(ctx)).toEqual([CONSOLE])
})

test.each([{ caa_identities: [] }, { acme_account_uri: null }])(
  "a relay that doesn't name its authority or account (%j) gets no records, which is reported",
  async (missing) => {
    const { ctx } = await enrolled((ctx) => savePolicy(ctx, { edge_dns_targets: { ...TARGETS, ...missing } }))
    expect(await caaRecords(ctx)).toMatchObject({ unknownRelayAuthority: true })
    expect(await printed(ctx)).toEqual([CONSOLE, ...APPS])
  },
)

test("without an enrollment, an account or an answer from the certificate authority it says why there are none", async () => {
  await expect(caaRecords(testContext())).rejects.toThrow("isn't enrolled with a Relay")
  const { ctx, acme } = await enrolled()
  acme.onRequest = (path) => (path.endsWith("/directory") ? { status: 503 } : null)
  await expect(caaRecords(ctx)).rejects.toThrow(/certificate authority localhost:\d+/)
  ctx.config.relay.acme.ca_bundle = "/nowhere.pem"
  await expect(caaRecords(ctx)).rejects.toThrow("The CA certificates in /nowhere.pem can't be used")
  saveAcmeAccountUrl(ctx, null)
  await expect(caaRecords(ctx)).rejects.toThrow("has no account at the certificate authority")
})
