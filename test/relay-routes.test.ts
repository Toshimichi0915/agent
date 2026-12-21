import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { deleteWorkspace } from "../src/daemon/core/workspaces.ts"
import type { RelaySiteRow, WebSiteRow } from "../src/daemon/db/rows.ts"
import { newDomain, saveDomain } from "../src/daemon/relay/domains.ts"
import { CAPABILITIES, type SyncRoutesAck } from "../src/daemon/relay/messages.ts"
import { addsDomain, applyReply, buildRoutes, exposures, removesExposure, type Routes } from "../src/daemon/relay/routes.ts"
import { beginEnrollment, completeEnrollment, savePolicy, storedPolicy } from "../src/daemon/relay/store.ts"
import { webErrorText } from "../src/shared/wording.ts"
import { addWebSite, notificationsOf, world } from "./helpers.ts"

const ALL = new Set(CAPABILITIES)
const PLAN = { plan: "free", max_web_sites: 1, allow_public_sites: true, custom_domains_allowed: false, max_custom_domains: 0 } as const

function relayed() {
  const w = world()
  w.ctx.config.console.base_url = "https://demo.hortus.me"
  w.ctx.config.web.base_domain = "demo.hortus.app"
  w.ctx.config.ssh.listen = "127.0.0.1:2222"
  const key = beginEnrollment(w.ctx, "relay.example.net", null)
  completeEnrollment(w.ctx, key, {
    instanceId: "demo",
    consoleHost: "demo.hortus.me",
    webBaseDomain: "demo.hortus.app",
    policy: { upgrade_url: "https://up.example.net" },
  })
  return w
}

const reply = (accepted: string[], rejected: Record<string, SyncRoutesAck["rejected"][number]["reason"]> = {}): SyncRoutesAck => ({
  revision: 1,
  console_accepted: true,
  ssh_accepted: true,
  accepted,
  rejected: Object.entries(rejected).map(([site_id, reason]) => ({ site_id, subdomain: "x", reason })),
  custom_domains: [],
  policy: PLAN,
})
const site = (ctx: Ctx, id: string) => ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE id = ?", id)!
const notices = (ctx: Ctx, userId: string) =>
  ctx.db.all<{ event_type: string; title: string; console_url: string }>("SELECT * FROM notifications WHERE user_id = ?", userId)
const rejection = (ctx: Ctx, id: string) => ctx.db.get<RelaySiteRow>("SELECT * FROM relay_sites WHERE site_id = ?", id)?.rejection ?? null

test("the routes list the Console and every app that is on, oldest first and then by id, leaving out defaults", () => {
  const { ctx, teamWs, aliceWs } = relayed()
  const created = "2026-01-02T00:00:00.000Z"
  addWebSite(ctx, teamWs, { id: "site_b", subdomain: "b", created })
  addWebSite(ctx, aliceWs, { id: "site_a", subdomain: "a", visibility: "public", cacheMode: "bypass", created })
  addWebSite(ctx, teamWs, { id: "site_c", subdomain: "c", visibility: "public", created: "2026-01-01T00:00:00.000Z" })
  addWebSite(ctx, teamWs, { id: "site_d", subdomain: "d", cacheMode: "bypass", created: "2026-01-03T00:00:00.000Z" })
  addWebSite(ctx, teamWs, { id: "site_off", subdomain: "off", enabled: false })
  expect(buildRoutes(ctx, ALL)).toEqual({
    console: { host: "demo.hortus.me", ssh_enabled: true },
    web_sites: [
      { site_id: "site_c", subdomain: "c", visibility: "public" },
      { site_id: "site_a", subdomain: "a", visibility: "public", cache_mode: "bypass" },
      { site_id: "site_b", subdomain: "b", visibility: "private" },
      { site_id: "site_d", subdomain: "d", visibility: "private" },
    ],
  })
  expect(buildRoutes(ctx, new Set(["tls_alpn01"])).web_sites[1]).toEqual({ site_id: "site_a", subdomain: "a", visibility: "public" })
})

test("SSH is offered only while both the SSH server and the relay's SSH setting are on", () => {
  const { ctx } = relayed()
  const offered = () => buildRoutes(ctx, ALL).console.ssh_enabled
  expect(offered()).toBe(true)
  ctx.config.relay.ssh_enabled = false
  expect(offered()).toBe(false)
  Object.assign(ctx.config, { relay: { ...ctx.config.relay, ssh_enabled: true }, ssh: { ...ctx.config.ssh, listen: null } })
  expect(offered()).toBe(false)
})

test("no app is listed without a web base domain, from a workspace that is being deleted or whose owner can't publish", async () => {
  const { ctx, root, alice, teamWs, aliceWs } = relayed()
  const team = addWebSite(ctx, teamWs)
  const own = addWebSite(ctx, aliceWs)
  const listed = () => buildRoutes(ctx, ALL).web_sites.map(({ site_id }) => site_id)
  expect(listed().sort()).toEqual([team, own].sort())
  ctx.config.web.base_domain = null
  expect(listed()).toEqual([])
  ctx.config.web.base_domain = "demo.hortus.app"
  const deleted = deleteWorkspace(ctx, root, teamWs)
  expect(listed()).toEqual([own])
  await deleted
  ctx.db.run("UPDATE users SET disabled = 1 WHERE id = ?", alice.id)
  expect(listed()).toEqual([])
})

test("a site that goes, moves or becomes private, and SSH turned off, remove exposure; other changes don't", () => {
  const before: Routes = { console: { host: "demo.hortus.me", ssh_enabled: true }, web_sites: [{ site_id: "s1", subdomain: "a", visibility: "public" }] }
  const after = (change: object, ssh_enabled = true): Routes => ({
    console: { ...before.console, ssh_enabled },
    web_sites: [{ ...before.web_sites[0]!, ...change }],
  })
  const removes = (routes: Routes) => removesExposure(exposures(before), exposures(routes))
  expect(removes({ ...before, web_sites: [] })).toBe(true)
  expect(removes(after({ subdomain: "b" }))).toBe(true)
  expect(removes(after({ visibility: "private" }))).toBe(true)
  expect(removes(after({}, false))).toBe(true)
  expect(removes(after({ cache_mode: "bypass" }))).toBe(false)
  expect(removes({ ...before, web_sites: [...before.web_sites, { site_id: "s2", subdomain: "b", visibility: "public" }] })).toBe(false)
  expect(removesExposure(exposures(after({ visibility: "private" }, false)), exposures(before))).toBe(false)
})

test("a custom domain that goes or changes and a www redirect that ends remove exposure, and a new domain is told apart from other changes", () => {
  const withDomain = (change: object): Routes => ({
    console: { host: "demo.hortus.me", ssh_enabled: false },
    web_sites: [{ site_id: "s1", subdomain: "a", visibility: "public", ...change }],
  })
  const [none, plain, www, other] = [{}, { custom_domain: "a.net" }, { custom_domain: "a.net", www_redirect: true }, { custom_domain: "b.net" }].map(
    withDomain,
  ) as [Routes, Routes, Routes, Routes]
  const removes = (before: Routes, after: Routes) => removesExposure(exposures(before), exposures(after))
  expect([removes(plain, none), removes(plain, other), removes(www, plain)]).toEqual([true, true, true])
  expect([removes(none, www), removes(plain, www), removes(plain, plain)]).toEqual([false, false, false])
  expect([addsDomain(none, plain), addsDomain(plain, other)]).toEqual([true, true])
  expect([addsDomain(plain, www), addsDomain(www, none), addsDomain(none, none)]).toEqual([false, false, false])
})

test("a public app's custom domain is listed while it is on, on a connection that has custom domains, whatever the plan says", () => {
  const { ctx, teamWs } = relayed()
  const statuses = [
    "pending_dns",
    "provisioning_tls",
    "active",
    "paused_quota",
    "blocked",
    "error",
    "paused_disabled",
    "paused_private",
    "paused_manually",
  ] as const
  const domains = statuses.map((status, i) => {
    const id = addWebSite(ctx, teamWs, { subdomain: `s${i}`, visibility: "public", created: new Date(i).toISOString() })
    saveDomain(ctx, newDomain({ site_id: id, domain: `brand${i}.net`, www_redirect: i % 2 }, status))
    return id
  })
  const listed = (capabilities = ALL) => buildRoutes(ctx, capabilities).web_sites.map(({ custom_domain, www_redirect }) => [custom_domain, www_redirect])
  const on = [
    ["brand0.net", undefined],
    ["brand1.net", true],
    ["brand2.net", undefined],
  ]
  const none = [undefined, undefined]
  expect(listed()).toEqual([...on, ...Array(6).fill(none)])
  savePolicy(ctx, { custom_domains_allowed: false })
  expect(listed()).toEqual([...on, ...Array(6).fill(none)])
  expect(listed(new Set(["tls_alpn01", "l7_public_edge"]))).toEqual(Array(9).fill(none))
  ctx.db.run("UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", domains[0]!)
  expect(listed()[0]).toEqual(none)
})

test("apps the relay rejects for quota, a blocked address or missing verification are turned off, and their admins are told", () => {
  const { ctx, alice, bob, teamWs } = relayed()
  const reasons = { quota: "quota_exceeded", blocked: "blocked_sni", unverified: "public_requires_verification" } as const
  const ids = Object.keys(reasons).map(
    (subdomain, i) => [addWebSite(ctx, teamWs, { subdomain, created: new Date(i).toISOString() }), reasons[subdomain as keyof typeof reasons]] as const,
  )
  const fine = addWebSite(ctx, teamWs, { subdomain: "fine" })
  const sent = buildRoutes(ctx, ALL)
  applyReply(ctx, sent, reply([fine], Object.fromEntries(ids)), ALL)
  for (const [id, reason] of ids) {
    expect(site(ctx, id)).toMatchObject({ enabled: 0, last_error: `relay_${reason}` })
    expect(webErrorText(`relay_${reason}`)).toMatch(/^[A-Z].*\bRelay\b.*\.$/)
  }
  expect(site(ctx, fine)).toMatchObject({ enabled: 1, last_error: null })
  const url = `https://demo.hortus.me/w/${teamWs}/apps`
  expect(notices(ctx, alice.id)).toMatchObject([{ event_type: "web_site_relay_problem", title: "quota, blocked, unverified", console_url: url }])
  expect(notificationsOf(ctx, bob.id)).toEqual([])
  expect(buildRoutes(ctx, ALL).web_sites.map(({ site_id }) => site_id)).toEqual([fine])
  applyReply(ctx, buildRoutes(ctx, ALL), reply([fine]), ALL)
  expect(site(ctx, ids[0]![0]).enabled).toBe(0)
})

test("other rejections are kept for people to see, reported once, and leave the app on", () => {
  const { ctx, alice, teamWs } = relayed()
  const id = addWebSite(ctx, teamWs, { subdomain: "www" })
  const sent = buildRoutes(ctx, ALL)
  for (let i = 0; i < 2; i++) applyReply(ctx, sent, reply([], { [id]: "invalid_host" }), ALL)
  expect(site(ctx, id)).toMatchObject({ enabled: 1, last_error: null })
  expect(rejection(ctx, id)).toBe("invalid_host")
  expect(notificationsOf(ctx, alice.id)).toHaveLength(1)
  applyReply(ctx, sent, reply([id]), ALL)
  expect(rejection(ctx, id)).toBeNull()
  expect(notificationsOf(ctx, alice.id)).toHaveLength(1)
})

test("the reply says nothing about an app that changed after the routes were sent", () => {
  const { ctx, teamWs } = relayed()
  const [renamed, gone, off] = ["one", "two", "three"].map((subdomain) => addWebSite(ctx, teamWs, { subdomain })) as [string, string, string]
  const sent = buildRoutes(ctx, ALL)
  ctx.db.run("UPDATE workspace_web_sites SET subdomain = 'four' WHERE id = ?", renamed)
  ctx.db.run("DELETE FROM workspace_web_sites WHERE id = ?", gone)
  ctx.db.run("UPDATE workspace_web_sites SET enabled = 0 WHERE id = ?", off)
  applyReply(ctx, sent, reply([], { [renamed]: "blocked_sni", [gone]: "invalid_host", [off]: "quota_exceeded" }), ALL)
  expect(site(ctx, renamed)).toMatchObject({ enabled: 1, last_error: null })
  expect(site(ctx, off)).toMatchObject({ enabled: 0, last_error: null })
  expect(ctx.db.all("SELECT * FROM relay_sites")).toEqual([])
})

test("only the first 256 apps are listed, and the others count as rejected for quota", () => {
  const { ctx, alice, teamWs } = relayed()
  const ids = Array.from({ length: 258 }, (_, i) => addWebSite(ctx, teamWs, { subdomain: `app-${i}`, created: new Date(i * 1000).toISOString() }))
  const sent = buildRoutes(ctx, ALL)
  expect(sent.web_sites.map(({ site_id }) => site_id)).toEqual(ids.slice(0, 256))
  applyReply(ctx, sent, reply(ids.slice(0, 256)), ALL)
  expect(ids.map((id) => site(ctx, id).enabled)).toEqual([...Array<number>(256).fill(1), 0, 0])
  expect(site(ctx, ids[257]!).last_error).toBe("relay_quota_exceeded")
  expect(notices(ctx, alice.id)).toMatchObject([{ title: "app-256, app-257" }])
})

test("the reply's policy is stored and the rest of the policy kept", () => {
  const { ctx } = relayed()
  applyReply(ctx, buildRoutes(ctx, ALL), reply([]), ALL)
  expect(storedPolicy(ctx)).toEqual({ upgrade_url: "https://up.example.net", ...PLAN })
})

test.each<[string, (a: string, b: string) => SyncRoutesAck]>([
  ["leaves a site out", (a) => reply([a])],
  ["names a site twice", (a, b) => reply([a, a, b])],
  ["accepts and rejects the same site", (a, b) => reply([a, b], { [b]: "invalid_host" })],
  ["names a site that wasn't sent", (a, b) => reply([a, b, "other"])],
  ["names another site instead", (a) => reply([a, "other"])],
])("a reply that %s is a protocol violation, and nothing of it is used", (_, answer) => {
  const { ctx, teamWs } = relayed()
  const [a, b] = [addWebSite(ctx, teamWs), addWebSite(ctx, teamWs)]
  expect(() => applyReply(ctx, buildRoutes(ctx, ALL), answer(a, b), ALL)).toThrow("exactly once")
  expect(storedPolicy(ctx)).not.toHaveProperty("plan")
  expect(ctx.db.all("SELECT * FROM relay_sites")).toEqual([])
})
