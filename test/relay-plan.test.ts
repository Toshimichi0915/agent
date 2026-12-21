import { afterEach, describe, expect, test, vi } from "vitest"

import { createWorkspace } from "../src/daemon/core/workspaces.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { customDomainLimit, domainOf } from "../src/daemon/relay/domains.ts"
import { buildRoutes } from "../src/daemon/relay/routes.ts"
import { beginEnrollment, completeEnrollment, savePolicy } from "../src/daemon/relay/store.ts"
import { getSite, setSiteDomain } from "../src/daemon/web/sites.ts"
import type { HostingRelay, Snapshot } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { addWebSite, notificationsOf, testContext, world } from "./helpers.ts"
import { fakeWebVms, siteInput } from "./web-helpers.ts"

vi.mock("node:dns/promises", () => import("./no-dns.ts"))

afterEach(() => void vi.restoreAllMocks())

function planned(policy: Parameters<typeof savePolicy>[1] = {}) {
  const ctx = testContext()
  ctx.config.console.base_url = "http://localhost:7443"
  ctx.config.web.base_domain = "demo.hortus.app"
  ctx.config.workspaces.min_free_disk_mb = 0
  ctx.config.relay.enabled = true
  const names = { instanceId: "demo", consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app" }
  completeEnrollment(ctx, beginEnrollment(ctx, "relay.example.net", null), { ...names, policy })
  fakeWebVms(ctx)
  const w = world(ctx)
  const app = (workspaceId: string, subdomain: string, enabled = true) => addWebSite(ctx, workspaceId, { subdomain, visibility: "public", enabled })
  const isOn = (id: string) => !!getSite(ctx, id)!.enabled
  const call = (as: UserRow, path: string, body: unknown = {}) => client(ctx, as)("POST", path, body)
  const enable = (as: UserRow, id: string, swapSiteId?: string) => call(as, `/api/web-sites/${id}/enabled`, { enabled: true, swapSiteId })
  const domain = (id: string, name: string, status = "active") => {
    setSiteDomain(ctx, w.alice, id, { domain: name, wwwRedirect: false })
    ctx.db.run("UPDATE relay_domains SET status = ? WHERE site_id = ?", status, id)
  }
  return { ...w, app, isOn, call, enable, domain }
}

const messageOf = async (response: Response) => ((await response.json()) as { error: { message: string } }).error.message

describe("the relay's limit of apps", () => {
  test("turning on, creating and saving an app past the limit are refused, and nothing is changed", async () => {
    const { ctx, alice, teamWs, app, isOn, call, enable } = planned({ max_web_sites: 1 })
    app(teamWs, "blog")
    const shop = app(teamWs, "shop", false)
    const refused = await enable(alice, shop)
    expect(refused.status).toBe(409)
    expect(await messageOf(refused)).toBe(
      "This server already runs the only web app that it can publish through the Relay. Turn off or swap another app first, or ask a System Admin about the plan.",
    )
    expect(isOn(shop)).toBe(false)
    const input = siteInput(5100, { name: "new", subdomain: "new" })
    expect((await call(alice, `/api/workspaces/${teamWs}/web-sites`, { ...input, enabled: true })).status).toBe(409)
    expect((await call(alice, `/api/workspaces/${teamWs}/web-sites`, { ...input, enabled: false })).status).toBe(200)
    const saved = await client(ctx, alice)("PUT", `/api/web-sites/${shop}`, { ...siteInput(5101, { name: "renamed", subdomain: "shop" }), enabled: true })
    expect(saved.status).toBe(409)
    expect(getSite(ctx, shop)).toMatchObject({ name: "shop", enabled: 0 })
  })

  test("an app that is on can still be changed at the limit", async () => {
    const { ctx, alice, teamWs, app } = planned({ max_web_sites: 1 })
    const blog = app(teamWs, "blog")
    const body = { ...siteInput(5100, { name: "Blog", subdomain: "blog" }), enabled: true }
    expect((await client(ctx, alice)("PUT", `/api/web-sites/${blog}`, body)).status).toBe(200)
  })

  test("apps of all workspaces count, but not those that are off or that the relay refuses for another reason", async () => {
    const { ctx, alice, teamWs, aliceWs, app, enable } = planned({ max_web_sites: 2 })
    app(aliceWs, "elsewhere")
    app(aliceWs, "off", false)
    const invalid = app(teamWs, "invalid")
    ctx.db.run("INSERT INTO relay_sites (site_id, rejection) VALUES (?, 'invalid_host')", invalid)
    expect((await enable(alice, app(teamWs, "second", false))).status).toBe(200)
    expect((await enable(alice, app(teamWs, "third", false))).status).toBe(409)
  })

  test.each<[string, (w: ReturnType<typeof planned>) => void]>([
    ["the relay is off", ({ ctx }) => void (ctx.config.relay.enabled = false)],
    ["the plan names no limit", ({ ctx }) => savePolicy(ctx, { max_web_sites: 0 })],
  ])("there is no such limit while %s", async (_, change) => {
    const w = planned({ max_web_sites: 1 })
    w.app(w.teamWs, "blog")
    change(w)
    expect((await w.enable(w.alice, w.app(w.teamWs, "shop", false))).status).toBe(200)
  })
})

describe("turning another app off in exchange", () => {
  test("works for turning on, creating and saving an app, also with an app of another workspace", async () => {
    const { ctx, alice, teamWs, aliceWs, app, isOn, call, enable } = planned({ max_web_sites: 1 })
    const [blog, shop] = [app(aliceWs, "blog"), app(teamWs, "shop", false)]
    expect((await enable(alice, shop, blog)).status).toBe(200)
    expect([isOn(blog), isOn(shop)]).toEqual([false, true])

    const input = siteInput(5100, { name: "new", subdomain: "new" })
    const created = await call(alice, `/api/workspaces/${teamWs}/web-sites`, { ...input, enabled: true, swapSiteId: shop })
    const { id } = (await created.json()) as { id: string }
    expect([isOn(shop), isOn(id)]).toEqual([false, true])

    const body = { ...siteInput(5101, { name: "blog", subdomain: "blog" }), enabled: true, swapSiteId: id }
    expect((await client(ctx, alice)("PUT", `/api/web-sites/${blog}`, body)).status).toBe(200)
    expect([isOn(blog), isOn(id)]).toEqual([true, false])
  })

  test("is refused for an app that the person doesn't administer or for the app itself, and changes nothing", async () => {
    const { alice, root, carol, teamWs, aliceWs, app, isOn, enable } = planned({ max_web_sites: 1 })
    const [blog, shop] = [app(aliceWs, "blog"), app(teamWs, "shop", false)]
    expect([(await enable(root, shop, blog)).status, (await enable(carol, shop, blog)).status]).toEqual([403, 404])
    const own = await enable(alice, shop, shop)
    expect([own.status, await messageOf(own)]).toEqual([400, "Choose another app to turn off in exchange for this one."])
    expect([isOn(blog), isOn(shop)]).toEqual([true, false])
  })

  test("needs a Workspace Admin of the other app's workspace as well", async () => {
    const { ctx, carol, teamWs, app, isOn, enable } = planned({ max_web_sites: 1 })
    const others = app(teamWs, "others", true)
    const carols = createWorkspace(ctx, carol, { name: "carol-ws", ownerKind: "user", ownerId: carol.id })
    const mine = app(carols, "mine", false)
    expect((await enable(carol, mine, others)).status).toBe(404)
    expect([isOn(others), isOn(mine)]).toEqual([true, false])
  })

  test("leaves the other app on when there is still no room, or when the app can't be turned on", async () => {
    const { ctx, alice, teamWs, app, isOn, enable, domain } = planned()
    const [first, second, shop] = [app(teamWs, "first"), app(teamWs, "second"), app(teamWs, "shop", false)]
    domain(first, "mybrand.net")
    savePolicy(ctx, { max_web_sites: 1 })
    expect((await enable(alice, shop, first)).status).toBe(409)
    expect([isOn(first), isOn(shop), domainOf(ctx, first)!.status]).toEqual([true, false, "active"])

    savePolicy(ctx, { max_web_sites: 2 })
    ctx.db.run("UPDATE workspace_web_sites SET credential_ids = ? WHERE id = ?", JSON.stringify(["cred_gone"]), shop)
    expect((await enable(alice, shop, first)).status).toBe(400)
    expect([isOn(first), isOn(second), isOn(shop)]).toEqual([true, true, false])
  })
})

describe("System Admins act on apps of workspaces they don't belong to", () => {
  test("they turn an app off, which its Workspace Admins are told, but can't turn it on", async () => {
    const { ctx, root, alice, bob, teamWs, app, isOn, call, enable } = planned()
    const blog = app(teamWs, "blog")
    expect((await call(root, `/api/web-sites/${blog}/enabled`, { enabled: false })).status).toBe(200)
    expect(isOn(blog)).toBe(false)
    expect(getSite(ctx, blog)!.last_error).toBe("turned_off_by_system_admin")
    expect(notificationsOf(ctx, alice.id)).toEqual([{ event_type: "web_vm_stopped", workspace_id: teamWs }])
    expect(notificationsOf(ctx, bob.id)).toEqual([])
    expect((await call(root, `/api/web-sites/${blog}/enabled`, { enabled: false })).status).toBe(200)
    expect(notificationsOf(ctx, alice.id)).toHaveLength(1)
    expect((await enable(root, blog)).status).toBe(403)
    expect((await enable(alice, blog)).status).toBe(200)
    expect(getSite(ctx, blog)).toMatchObject({ enabled: 1, last_error: null })
  })

  test("they pause a custom domain, which its Workspace Admins are told, but can't turn it back on", async () => {
    const { ctx, root, alice, teamWs, app, call, domain } = planned()
    const blog = app(teamWs, "blog")
    domain(blog, "mybrand.net")
    expect((await call(root, `/api/web-sites/${blog}/domain/pause`)).status).toBe(200)
    expect(domainOf(ctx, blog)!.status).toBe("paused_manually")
    expect(notificationsOf(ctx, alice.id)).toEqual([{ event_type: "web_address_problem", workspace_id: teamWs }])
    await call(root, `/api/web-sites/${blog}/domain/pause`)
    expect(notificationsOf(ctx, alice.id)).toHaveLength(1)
    expect((await call(root, `/api/web-sites/${blog}/domain/resume`)).status).toBe(403)
  })

  test("Workspace Admins aren't told about what one of them did, and nobody else may do it", async () => {
    const { ctx, alice, bob, carol, teamWs, app, isOn, call, domain } = planned()
    const blog = app(teamWs, "blog")
    domain(blog, "mybrand.net")
    for (const [person, refusal] of [
      [bob, 403],
      [carol, 404],
    ] as const) {
      expect((await call(person, `/api/web-sites/${blog}/enabled`, { enabled: false })).status).toBe(refusal)
      expect((await call(person, `/api/web-sites/${blog}/domain/pause`)).status).toBe(refusal)
    }
    expect([isOn(blog), domainOf(ctx, blog)!.status]).toEqual([true, "active"])
    expect((await call(alice, `/api/web-sites/${blog}/domain/pause`)).status).toBe(200)
    expect((await call(alice, `/api/web-sites/${blog}/enabled`, { enabled: false })).status).toBe(200)
    expect(getSite(ctx, blog)!.last_error).toBeNull()
    expect(notificationsOf(ctx, alice.id)).toEqual([])
  })
})

describe("a custom domain that someone paused", () => {
  test("stays paused until someone turns it back on, also when its app is turned off and on or hidden and opened in between", async () => {
    const { ctx, alice, teamWs, app, call, enable, domain } = planned()
    const blog = app(teamWs, "blog")
    domain(blog, "mybrand.net")
    const status = () => domainOf(ctx, blog)!.status
    const routed = () => buildRoutes(ctx, new Set(["l7_public_edge", "custom_domains"])).web_sites[0]?.custom_domain
    expect(routed()).toBe("mybrand.net")
    await call(alice, `/api/web-sites/${blog}/domain/pause`)
    expect([status(), routed()]).toEqual(["paused_manually", undefined])
    await call(alice, `/api/web-sites/${blog}/enabled`, { enabled: false })
    expect(await messageOf(await call(alice, `/api/web-sites/${blog}/domain/resume`))).toBe("This app is turned off. Turn it on first, then its custom domain.")
    await enable(alice, blog)
    for (const visibility of ["private", "public"] as const) {
      const body = { ...siteInput(5100, { name: "blog", subdomain: "blog", visibility }), enabled: true }
      expect((await client(ctx, alice)("PUT", `/api/web-sites/${blog}`, body)).status).toBe(200)
    }
    expect([status(), routed()]).toEqual(["paused_manually", undefined])
    const seen = (await client(ctx, alice).json<Snapshot>("GET", "/api/snapshot")).webSites.find(({ id }) => id === blog)!
    expect(seen.relay!.customDomain).toMatchObject({ domain: "mybrand.net", status: "paused_manually", error: null })
    expect((await call(alice, `/api/web-sites/${blog}/domain/resume`)).status).toBe(200)
    expect([status(), routed()]).toEqual(["pending_dns", "mybrand.net"])
  })

  test("makes room for another one, and can't come back while the limit is used up", async () => {
    const { ctx, alice, teamWs, app, call, domain } = planned({ max_custom_domains: 1 })
    const [blog, shop] = [app(teamWs, "blog"), app(teamWs, "shop")]
    domain(blog, "mybrand.net")
    expect(() => setSiteDomain(ctx, alice, shop, { domain: "shop.net", wwwRedirect: false })).toThrow("Pause or remove one first")
    await call(alice, `/api/web-sites/${blog}/domain/pause`)
    domain(shop, "shop.net")
    expect((await call(alice, `/api/web-sites/${blog}/domain/resume`)).status).toBe(409)
    expect(domainOf(ctx, blog)!.status).toBe("paused_manually")
  })

  test("needs a custom domain", async () => {
    const { alice, teamWs, app, call } = planned()
    expect((await call(alice, `/api/web-sites/${app(teamWs, "blog")}/domain/pause`)).status).toBe(409)
  })
})

describe("what people in a workspace learn about the relay's plan", () => {
  const relayOf = async (w: ReturnType<typeof planned>, user: UserRow) =>
    (await client(w.ctx, user).json<Snapshot>("GET", "/api/snapshot")).webHosting.relay as HostingRelay

  test("the plan and the counts of the whole server, with the number but never the names of what they can't see", async () => {
    const w = planned({ plan: "paid", max_web_sites: 5, max_custom_domains: 3, upgrade_url: "https://relay.example.net/plans" })
    const { alice, bob, carol, root, teamWs, aliceWs, app, domain } = w
    app(teamWs, "blog")
    app(teamWs, "off", false)
    const secret = app(aliceWs, "very-secret")
    domain(secret, "secret-brand.net")
    const usage = { apps: { active: 2, limit: 5 }, customDomains: { active: 1, limit: 3 } }
    const plan = { name: "paid", maxApps: 5, maxCustomDomains: 3, publicApps: true, upgradeUrl: "https://relay.example.net/plans", graceUntil: null }
    expect(await relayOf(w, alice)).toMatchObject({ usage, plan, elsewhere: { apps: 0, customDomains: 0 } })
    expect(await relayOf(w, bob)).toMatchObject({ usage, plan, elsewhere: { apps: 1, customDomains: 1 } })
    expect(JSON.stringify(await client(w.ctx, bob).json("GET", "/api/snapshot"))).not.toMatch(/secret/)
    for (const outsider of [carol, root]) expect(await relayOf(w, outsider)).toBeNull()
  })

  test("a plan without custom domains has room for none, and one that names no limit has the relay's own", () => {
    const { ctx } = planned({ custom_domains_allowed: false, max_custom_domains: 3 })
    expect(customDomainLimit(ctx)).toBe(0)
    savePolicy(ctx, { custom_domains_allowed: true, max_custom_domains: 0 })
    expect(customDomainLimit(ctx)).toBe(48)
  })
})
