import { afterEach, describe, expect, test, vi } from "vitest"

import { revalidate } from "../src/daemon/core/revalidate.ts"
import type { RelayDomainRow, RelaySiteRow, WebSiteRow } from "../src/daemon/db/rows.ts"
import { RequestError, type RelayConnection } from "../src/daemon/relay/connection.ts"
import { DomainChecks } from "../src/daemon/relay/domain-checks.ts"
import { applyStatus, domainOf, newDomain, nextDomain, saveDomain, type DomainEvent, type Happened, type Report } from "../src/daemon/relay/domains.ts"
import { CAPABILITIES, edgeTlsStatus, type Capability, type Policy, type SyncRoutesAck } from "../src/daemon/relay/messages.ts"
import { applyReply, buildRoutes } from "../src/daemon/relay/routes.ts"
import { beginEnrollment, completeEnrollment, savePolicy } from "../src/daemon/relay/store.ts"
import { setSiteDomain } from "../src/daemon/web/sites.ts"
import { DOMAIN_ERRORS, RELAY_DOMAIN_STATUSES, type CustomDomainStatus, type DomainError, type Snapshot } from "../src/shared/model.ts"
import { addressErrorText, domainErrorText, wwwErrorText } from "../src/shared/wording.ts"
import { client, ORIGIN, status } from "./client.ts"
import { addWebSite, envCredential, testContext, world } from "./helpers.ts"
import { advance, useFakeTime } from "./relay-helpers.ts"
import { fakeWebVms, siteInput } from "./web-helpers.ts"

const PUBKEY = "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg"
const ALL = new Set<Capability>(CAPABILITIES)
const WITHOUT = new Set<Capability>(["tls_alpn01", "l7_public_edge"])
const HOUR = 3_600_000
const NOON = "2026-12-14T12:00:00Z"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

type AckEntry = SyncRoutesAck["custom_domains"][number]
const ROW: RelayDomainRow = {
  site_id: "s1",
  domain: "mybrand.net",
  www_redirect: 1,
  status: "active",
  www_status: "active",
  error: "txt_expiring",
  www_error: "acme_failed",
  message: "Put the record back.",
  cert_not_after: "2027-01-01T00:00:00Z",
  observed: JSON.stringify({ txt_matched: false }),
  observed_www: JSON.stringify({ a: ["198.51.100.1"] }),
  checked_at: NOON,
}
const UNKNOWN = {
  error: null,
  www_error: null,
  message: null,
  cert_not_after: null,
  observed: null,
  observed_www: null,
  checked_at: null,
}
const observed = { cname: null, a: ["198.51.100.9"], aaaa: [], txt_matched: true, unexpected_ips: [], caa_warning: null }
const observed_www = { cname: "edge.example.dev", a: [], aaaa: [], unexpected_ips: [], caa_warning: null }
const report = (changes: Partial<Report> = {}): Report => ({ status: "active", www_status: "disabled", error: null, www_error: null, ...changes })
const full = (changes: Partial<Report> = {}): Report => ({
  ...report(),
  message: null,
  cert_not_after: null,
  cert_sha256: null,
  www_cert_not_after: null,
  observed: null,
  observed_www: null,
  checked_at: NOON,
  ...changes,
})

describe("what each event does to a custom domain's status", () => {
  const same = "unchanged"
  const reported = "as reported"
  const EVENTS = ["app_off", "app_private", "app_public", "resumed", "unavailable", "reported", "observed", "paused"] as const satisfies DomainEvent[]
  const TABLE: Record<CustomDomainStatus, (CustomDomainStatus | typeof same | typeof reported)[]> = {
    pending_dns: ["paused_disabled", "paused_private", same, same, "paused_disabled", reported, same, "paused_manually"],
    provisioning_tls: ["paused_disabled", "paused_private", same, same, "paused_disabled", reported, same, "paused_manually"],
    active: ["paused_disabled", "paused_private", same, same, "paused_disabled", reported, same, "paused_manually"],
    paused_quota: [same, same, same, "pending_dns", same, same, same, same],
    blocked: [same, same, same, "pending_dns", same, same, same, same],
    error: [same, same, same, "pending_dns", same, same, same, same],
    paused_disabled: [same, "paused_private", "pending_dns", "pending_dns", same, same, same, "paused_manually"],
    paused_private: ["paused_disabled", same, "pending_dns", "pending_dns", "paused_disabled", same, same, "paused_manually"],
    paused_manually: [same, same, same, "pending_dns", same, same, same, same],
  }
  const cases = (Object.keys(TABLE) as CustomDomainStatus[]).flatMap((before) => EVENTS.map((event, i) => [before, event, TABLE[before][i]!] as const))
  const served = (one: CustomDomainStatus) => ["pending_dns", "provisioning_tls", "active"].includes(one)
  const happened = (event: DomainEvent, status: Report["status"]): Happened =>
    event === "reported" || event === "observed" ? { event, report: full({ status, www_status: "active", observed, observed_www }) } : { event }

  test.each(cases)("%s, then %s: %s", (before, event, after) => {
    const row = { ...ROW, status: before, www_status: served(before) ? ("active" as const) : ("disabled" as const) }
    for (const status of RELAY_DOMAIN_STATUSES) {
      const next = nextDomain(row, happened(event, status))
      const expected = after === same ? before : after === reported ? status : after
      expect(next.status).toBe(expected)
      if (event === "observed" && served(before)) {
        expect(next).toEqual({ ...row, observed: JSON.stringify(observed), observed_www: JSON.stringify(observed_www) })
      } else if (after === same) expect(next).toEqual(row)
      else if (after !== reported) expect(next).toEqual({ ...row, ...UNKNOWN, status: expected, www_status: served(expected) ? "pending_dns" : "disabled" })
      expect(nextDomain({ ...row, www_redirect: 0, www_status: "disabled" }, happened(event, status)).www_status).toBe("disabled")
    }
  })

  test("a report replaces errors and words, and what it leaves out of the certificates and DNS results stays while the name is active", () => {
    const later = "2026-12-15T00:00:00Z"
    expect(nextDomain(ROW, { event: "reported", report: full({ www_status: "active", checked_at: later }) })).toEqual({
      ...ROW,
      error: null,
      www_error: null,
      message: null,
      checked_at: later,
    })
    const renewed = { cert_not_after: "2027-06-01T00:00:00Z" }
    expect(nextDomain(ROW, { event: "reported", report: full({ www_status: "active", ...renewed }) })).toMatchObject(renewed)
  })

  test.each(RELAY_DOMAIN_STATUSES.filter((one) => one !== "active"))("a report of %s leaves no certificate, even if it names one", (next) => {
    const row = nextDomain(ROW, { event: "reported", report: full({ status: next, www_status: "provisioning_tls", cert_not_after: NOON }) })
    expect(row).toMatchObject({ status: next, cert_not_after: null })
  })

  test("a www status that hortus doesn't know keeps the stored one", () => {
    const next = nextDomain(ROW, { event: "reported", report: full({ www_status: "unknown" }) })
    expect(next).toMatchObject({ www_status: "active" })
  })

  test("what is known about www is forgotten when it is off at the relay, the redirect is off or the domain stops", () => {
    const gone = { www_status: "disabled", www_error: null, observed_www: null }
    const www: Partial<Report> = { www_status: "active", www_error: "acme_failed", observed_www }
    expect(nextDomain(ROW, { event: "reported", report: full({ ...www, www_status: "disabled" }) })).toMatchObject(gone)
    expect(nextDomain({ ...ROW, www_redirect: 0 }, { event: "reported", report: full(www) })).toMatchObject(gone)
    for (const stop of ["paused_quota", "blocked", "error"] as const) {
      expect(nextDomain(ROW, { event: "reported", report: full({ ...www, status: stop }) })).toMatchObject({ status: stop, ...gone })
    }
  })

  test("a reply to SYNC_ROUTES, which carries no words, keeps those that still fit", () => {
    const { status, www_status, error, www_error } = ROW
    const fits = { status, www_status, error, www_error } as Report
    expect(nextDomain(ROW, { event: "reported", report: fits })).toEqual(ROW)
    expect(nextDomain(ROW, { event: "reported", report: { ...fits, error: null } })).toEqual({ ...ROW, error: null, message: null })
  })
})

function domainWorld({ policy = {} }: { policy?: Partial<Policy> } = {}) {
  const people = world(testContext())
  const { ctx, teamWs, alice } = people
  ctx.config.console.base_url = ORIGIN
  ctx.config.web.base_domain = "demo.hortus.app"
  ctx.config.workspaces.min_free_disk_mb = 0
  Object.assign(ctx.config.relay, { enabled: true, endpoint: "relay.hortus.me" })
  const names = { instanceId: "demo", consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app" }
  completeEnrollment(ctx, beginEnrollment(ctx, "relay.hortus.me", null), { ...names, policy: { custom_domains_allowed: true, ...policy } })
  ctx.db.run("UPDATE relay_enrollments SET public_key = ?", PUBKEY)
  fakeWebVms(ctx)

  type Fake = { capabilities: Set<Capability>; limits: { custom_domain_verifies_per_min: number }; closing: boolean; routesUnanswered: boolean }
  const asked: { site_id: string; custom_domain: string }[] = []
  const relay = {
    current: null as Fake | null,
    answer: (() => Promise.resolve(full({ observed }))) as (request: (typeof asked)[number]) => Promise<Report>,
  }
  const checks = new DomainChecks(ctx, () => relay.current as unknown as RelayConnection)
  const connect = (capabilities = ALL, perMinute = 60) => {
    const request = async (_: string, body: (typeof asked)[number]) => {
      asked.push(body)
      return relay.answer(body)
    }
    const limits = { custom_domain_verifies_per_min: perMinute }
    return (relay.current = { capabilities, limits, closing: false, routesUnanswered: false, request } as Fake)
  }
  ctx.runtime.relay = {
    get current() {
      return relay.current
    },
    routesChanged() {},
    checkDomain: (siteId: string, domain: string) => checks.check(siteId, domain),
  } as unknown as typeof ctx.runtime.relay

  let added = 0
  const add = (name: string, fields: Parameters<typeof addWebSite>[2] = {}) =>
    addWebSite(ctx, teamWs, { name, subdomain: name.toLowerCase(), visibility: "public", created: new Date(++added).toISOString(), ...fields })
  const put = (siteId: string, domain: string, fields: Partial<RelayDomainRow> = {}) =>
    saveDomain(ctx, { ...newDomain({ site_id: siteId, domain, www_redirect: 0 }, "pending_dns"), ...fields })
  const reply = (entries: Partial<AckEntry>[] = [], rejected: SyncRoutesAck["rejected"] = [], capabilities = ALL) => {
    const routes = buildRoutes(ctx, capabilities)
    const policy = { plan: "oss", max_web_sites: 0, allow_public_sites: true, custom_domains_allowed: true, max_custom_domains: 0 } as const
    const accepted = routes.web_sites.map(({ site_id }) => site_id).filter((id) => !rejected.some(({ site_id }) => site_id === id))
    const custom_domains = entries.map((entry) => ({ ...report(), ...entry }) as AckEntry)
    const ack = { revision: 1, console_accepted: true, ssh_accepted: true, accepted, rejected, custom_domains, policy }
    return () => {
      applyReply(ctx, routes, ack, capabilities)
      if (relay.current) checks.routesAccepted(relay.current as unknown as RelayConnection, routes, ack)
    }
  }
  const says = (name: string, siteId: string, changes: Partial<Report> = {}, kind: "custom_domain" | "subdomain" = "custom_domain") =>
    applyStatus(ctx, edgeTlsStatus.parse({ hostname_kind: kind, site_id: siteId, hostname: name, ...report({ checked_at: NOON, ...changes }) }))
  const notices = (user = alice) =>
    ctx.db.all<{ title: string }>("SELECT title FROM notifications WHERE user_id = ? AND event_type = 'web_address_problem'", user.id).map(({ title }) => title)
  const domain = (siteId: string) => domainOf(ctx, siteId)
  const edge = (siteId: string) => ctx.db.get<RelaySiteRow>("SELECT * FROM relay_sites WHERE site_id = ?", siteId)
  const site = (siteId: string) => ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE id = ?", siteId)!
  const api = (user = alice) => client(ctx, user)
  const problem = (method: string, path: string, body?: unknown, user = alice) =>
    api(user)
      .json(method, `/api/web-sites/${path}`, body)
      .then(
        () => "ok",
        (error: { status: number; body: { error: { code: string; message: string } } }) => [error.status, error.body.error.code, error.body.error.message],
      )
  return { ...people, relay, checks, connect, asked, add, put, reply, says, notices, domain, edge, site, api, problem }
}

describe("what changes about the app", () => {
  const edit = (w: ReturnType<typeof domainWorld>, siteId: string, changes: object) => {
    const { name, subdomain, command, port } = w.site(siteId)
    return w.api().json("PUT", `/api/web-sites/${siteId}`, { ...siteInput(port, { name, subdomain, command }), enabled: true, ...changes })
  }

  test("turning the app off or making it private pauses the domain at once, and a person who reverses that brings it back", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    const known = { status: "active", cert_not_after: NOON, checked_at: NOON, observed: "{}" } as const
    w.put(shop, "mybrand.net", known)
    const turn = (enabled: boolean) => w.api().json("POST", `/api/web-sites/${shop}/enabled`, { enabled })
    const paused = (status: string) => ({ ...UNKNOWN, domain: "mybrand.net", status })

    await turn(false)
    expect(w.domain(shop)).toMatchObject(paused("paused_disabled"))
    await turn(true)
    expect(w.domain(shop)).toMatchObject(paused("pending_dns"))
    await edit(w, shop, { visibility: "private" })
    expect(w.domain(shop)).toMatchObject(paused("paused_private"))
    await edit(w, shop, { visibility: "private", enabled: false })
    expect(w.domain(shop)).toMatchObject(paused("paused_disabled"))
    await edit(w, shop, { visibility: "private" })
    expect(w.domain(shop)).toMatchObject(paused("paused_private"))
    await edit(w, shop, {})
    expect(w.domain(shop)).toMatchObject(paused("pending_dns"))

    w.put(shop, "mybrand.net", known)
    await edit(w, shop, { name: "Store", subdomain: "store" })
    expect(w.domain(shop)).toMatchObject(known)
    expect(w.notices()).toEqual([])
  })

  test.each([
    ["the relay no longer serves custom domains", (w: ReturnType<typeof domainWorld>) => w.connect(WITHOUT)],
    ["the plan has none", (w: ReturnType<typeof domainWorld>) => savePolicy(w.ctx, { custom_domains_allowed: false })],
    [
      "the plan's are used up",
      (w: ReturnType<typeof domainWorld>) => {
        savePolicy(w.ctx, { max_custom_domains: 1 })
        w.put(w.add("Other"), "other.net")
      },
    ],
  ])("an app that is turned on or opened again keeps its domain paused while %s", async (_, happens) => {
    const w = domainWorld()
    const [off, closed] = [w.add("Off", { enabled: false }), w.add("Closed", { visibility: "private" })]
    w.put(off, "off.net", { status: "paused_disabled" })
    w.put(closed, "closed.net", { status: "paused_private" })
    happens(w)
    await w.api().json("POST", `/api/web-sites/${off}/enabled`, { enabled: true })
    await edit(w, closed, {})
    for (const id of [off, closed]) expect(w.domain(id)).toMatchObject({ status: "paused_disabled" })
    expect(w.notices()).toEqual([])
  })

  test("a domain that the relay stopped for another reason stays stopped until a person turns it back on", async () => {
    const w = domainWorld()
    for (const stopped of ["paused_quota", "blocked", "error"] as const) {
      const id = w.add(stopped.replace("_", ""))
      w.put(id, `${stopped.replace("_", "")}.net`, { status: stopped, error: "blocked_domain" })
      await w.api().json("POST", `/api/web-sites/${id}/enabled`, { enabled: false })
      await w.api().json("POST", `/api/web-sites/${id}/enabled`, { enabled: true })
      expect(w.domain(id)).toMatchObject({ status: stopped, error: "blocked_domain" })
    }
  })

  test("an app that hortus turns off itself, for a revoked credential or a refusal of the relay, pauses its domain too", () => {
    const w = domainWorld()
    const [revoked, refused] = [w.add("Revoked"), w.add("Refused")]
    w.put(revoked, "revoked.net", { status: "active" })
    w.put(refused, "refused.net", { status: "active" })
    w.reply([], [{ site_id: refused, subdomain: "refused", reason: "quota_exceeded" }])()
    expect(w.site(refused)).toMatchObject({ enabled: 0 })
    expect(w.domain(refused)).toMatchObject({ status: "paused_disabled" })
    expect(w.domain(revoked)).toMatchObject({ status: "active" })
    const credential = envCredential(w.ctx, w.alice, `user:${w.alice.id}`, "key")
    w.ctx.db.run("UPDATE workspace_web_sites SET credential_ids = ? WHERE id = ?", JSON.stringify([credential]), revoked)
    revalidate(w.ctx)
    expect(w.site(revoked)).toMatchObject({ enabled: 0, last_error: "credential_revoked" })
    expect(w.domain(revoked)).toMatchObject({ status: "paused_disabled" })
  })

  test("a deleted app takes its domain with it, which another app can then use", async () => {
    const w = domainWorld()
    const [shop, blog] = [w.add("Shop"), w.add("Blog")]
    w.put(shop, "mybrand.net")
    await w.api().json("DELETE", `/api/web-sites/${shop}`)
    expect(w.domain(shop)).toBeUndefined()
    await w.api().json("PUT", `/api/web-sites/${blog}/domain`, { domain: "mybrand.net" })
    expect(w.domain(blog)).toMatchObject({ domain: "mybrand.net", status: "pending_dns" })
  })

  test("what the relay said about an app's own address is forgotten when the address changes, the app goes off or becomes private", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    const active = () => w.says("shop.demo.hortus.app", shop, { cert_not_after: NOON }, "subdomain")
    const forgotten = { edge_status: null, edge_error: null, edge_message: null, edge_cert_not_after: null }
    for (const change of [{ subdomain: "store" }, { visibility: "private" }, { enabled: false }]) {
      await edit(w, shop, {})
      w.ctx.db.run("UPDATE workspace_web_sites SET subdomain = 'shop' WHERE id = ?", shop)
      active()
      expect(w.edge(shop)).toMatchObject({ edge_status: "active" })
      await edit(w, shop, change)
      expect(w.edge(shop)).toMatchObject(forgotten)
    }
  })
})

describe("what the relay reports", () => {
  test("a reply to SYNC_ROUTES sets the status of each custom domain of an accepted app", () => {
    const w = domainWorld()
    const [shop, blog, silent] = [w.add("Shop"), w.add("Blog"), w.add("Silent")]
    w.put(shop, "mybrand.net", { www_redirect: 1, www_status: "pending_dns" })
    w.put(blog, "blog.net")
    w.put(silent, "silent.net", { status: "provisioning_tls" })
    w.reply([
      { site_id: shop, custom_domain: "mybrand.net", status: "active", www_status: "pending_dns", www_error: "dns_target_mismatch" },
      { site_id: blog, custom_domain: "blog.net", status: "paused_quota", error: "custom_domains_disabled" },
    ])()
    expect(w.domain(shop)).toMatchObject({ status: "active", error: null, www_status: "pending_dns", www_error: "dns_target_mismatch" })
    expect(w.domain(blog)).toMatchObject({ status: "paused_quota", error: "custom_domains_disabled" })
    expect(w.domain(silent)).toMatchObject({ status: "provisioning_tls" })
    expect(buildRoutes(w.ctx, ALL).web_sites.map(({ custom_domain }) => custom_domain)).toEqual(["mybrand.net", undefined, "silent.net"])
  })

  test("entries for a rejected app, for another domain and for an app that changed since are ignored", () => {
    const w = domainWorld()
    const [rejected, other, changed, removed, off] = ["Rejected", "Other", "Changed", "Removed", "Off"].map((name) => w.add(name)) as [
      string,
      string,
      string,
      string,
      string,
    ]
    for (const [id, name] of Object.entries({ rejected, other, changed, removed, off }).map(([name, id]) => [id, name] as const)) w.put(id, `${name}.net`)
    const apply = w.reply(
      [
        { site_id: rejected, custom_domain: "rejected.net" },
        { site_id: other, custom_domain: "another.net" },
        { site_id: changed, custom_domain: "changed.net" },
        { site_id: removed, custom_domain: "removed.net" },
        { site_id: off, custom_domain: "off.net" },
      ],
      [{ site_id: rejected, subdomain: "rejected", reason: "invalid_host" }],
    )
    w.put(changed, "new.net")
    w.ctx.db.run("DELETE FROM relay_domains WHERE site_id = ?", removed)
    w.put(off, "off.net", { status: "paused_disabled" })
    apply()
    expect([rejected, other, changed, off].map((id) => w.domain(id)?.status)).toEqual(["pending_dns", "pending_dns", "pending_dns", "paused_disabled"])
    expect(w.domain(removed)).toBeUndefined()
  })

  test("a connection that doesn't offer custom domains pauses them all, says so, and they come back only by hand", async () => {
    const w = domainWorld()
    const names = { pending_dns: "a.net", provisioning_tls: "b.net", active: "c.net", error: "d.net", paused_private: "e.net" } as const
    const ids = Object.entries(names).map(([status, domain], i) => {
      const id = w.add(`App${i}`)
      w.put(id, domain, { status: status as CustomDomainStatus, www_redirect: 1, www_status: "pending_dns", cert_not_after: NOON, error: "acme_failed" })
      return id
    })
    w.reply([], [], WITHOUT)()
    for (const id of ids.slice(0, 3)) expect(w.domain(id)).toMatchObject({ ...UNKNOWN, status: "paused_disabled", www_status: "disabled" })
    expect(ids.slice(3).map((id) => w.domain(id)!.status)).toEqual(["error", "paused_private"])
    expect(w.notices()).toHaveLength(3)
    expect(w.notices()[0]).toBe(
      "App0 (a.net): The Relay doesn't serve custom domains for this server at the moment. This one is paused until you activate it again.",
    )
    w.reply()()
    expect(w.domain(ids[0]!)).toMatchObject({ status: "paused_disabled" })
    await w.api().json("POST", `/api/web-sites/${ids[0]}/domain/resume`)
    expect(w.domain(ids[0]!)).toMatchObject({ status: "pending_dns", www_status: "pending_dns" })
  })

  test("a late report doesn't bring back a domain that was paused, removed, replaced or moved to another app", async () => {
    const w = domainWorld()
    const [off, closed, quota, removed, replaced, moved, taker] = ["Off", "Closed", "Quota", "Removed", "Replaced", "Moved", "Taker"].map((name) =>
      w.add(name),
    ) as [string, ...string[]] as [string, string, string, string, string, string, string]
    w.put(off, "off.net", { status: "paused_disabled" })
    w.put(closed, "closed.net", { status: "paused_private" })
    w.put(quota, "quota.net", { status: "paused_quota", error: "quota_exceeded" })
    w.put(replaced, "new.net")
    w.put(taker, "moved.net")
    const before = w.ctx.db.all("SELECT * FROM relay_domains")
    let commits = 0
    w.ctx.db.onCommit = () => void commits++
    for (const status of RELAY_DOMAIN_STATUSES) {
      const error = status === "blocked" ? "blocked_domain" : null
      w.says("off.net", off, { status, error })
      w.says("closed.net", closed, { status, error })
      w.says("quota.net", quota, { status, error })
      w.says("removed.net", removed, { status, error })
      w.says("old.net", replaced, { status, error })
      w.says("moved.net", moved, { status, error })
      w.says("ghost.net", "site_gone", { status, error })
    }
    expect(w.ctx.db.all("SELECT * FROM relay_domains")).toEqual(before)
    expect(commits).toBe(0)
    expect(w.notices()).toEqual([])
  })

  test("a report for an app that went off or private counts for nothing, whatever the domain's record says", () => {
    const w = domainWorld()
    const [off, closed] = [w.add("Off", { enabled: false }), w.add("Closed", { visibility: "private" })]
    w.put(off, "off.net")
    w.put(closed, "closed.net")
    w.says("off.net", off)
    w.says("closed.net", closed)
    for (const id of [off, closed]) expect(w.domain(id)).toMatchObject({ status: "pending_dns" })
  })

  test("a public app's own address shows that its certificate is on the way until the relay reports on it", () => {
    const w = domainWorld()
    const [shop, diary] = [w.add("Shop"), w.add("Diary", { visibility: "private" })]
    w.reply()()
    expect(w.edge(shop)).toMatchObject({ edge_status: "provisioning_tls", edge_cert_not_after: null })
    expect(w.edge(diary)?.edge_status ?? null).toBeNull()
    w.says("shop.demo.hortus.app", shop, { cert_not_after: NOON }, "subdomain")
    w.reply()()
    expect(w.edge(shop)).toMatchObject({ edge_status: "active", edge_cert_not_after: NOON })
    w.says("shop.demo.hortus.app", shop, { error: "acme_failed", message: "Failed." }, "subdomain")
    expect(w.edge(shop)).toMatchObject({ edge_status: "active", edge_error: "acme_failed", edge_message: "Failed.", edge_cert_not_after: NOON })
    w.says("shop.demo.hortus.app", shop, { status: "provisioning_tls", error: "caa_forbidden", cert_not_after: NOON }, "subdomain")
    expect(w.edge(shop)).toMatchObject({ edge_status: "provisioning_tls", edge_error: "caa_forbidden", edge_cert_not_after: null })
    w.reply([], [], new Set(["tls_alpn01"]))()
    expect(w.edge(shop)).toMatchObject({ edge_status: null, edge_error: null })
  })

  test("a report on an address that the app no longer has, or on one that isn't public and on, is ignored", () => {
    const w = domainWorld()
    const [shop, diary, off] = [w.add("Shop"), w.add("Diary", { visibility: "private" }), w.add("Off", { enabled: false })]
    w.says("store.demo.hortus.app", shop, {}, "subdomain")
    w.says("diary.demo.hortus.app", diary, {}, "subdomain")
    w.says("off.demo.hortus.app", off, {}, "subdomain")
    w.says("gone.demo.hortus.app", "site_gone", {}, "subdomain")
    expect(w.ctx.db.all("SELECT * FROM relay_sites")).toEqual([])
  })

  test("the same report again changes nothing and so wakes nobody", () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "mybrand.net")
    const tell = () => {
      w.says("mybrand.net", shop, { observed, error: "acme_failed" })
      w.says("shop.demo.hortus.app", shop, {}, "subdomain")
    }
    tell()
    let commits = 0
    w.ctx.db.onCommit = () => void commits++
    tell()
    expect(commits).toBe(0)
  })
})

describe("who hears of a problem", () => {
  test("certificate errors are reported to the app's admins at most once a day per name, also for www and the app's own address", () => {
    const w = domainWorld()
    vi.useFakeTimers({ toFake: ["Date"] })
    const shop = w.add("Shop")
    w.put(shop, "xn--wgv71a119e.jp", { www_redirect: 1, www_status: "pending_dns" })
    const tell = () => {
      for (const error of ["acme_failed", "caa_forbidden", "acme_rate_limited", "txt_expiring"] as const) {
        w.says("xn--wgv71a119e.jp", shop, { error, www_status: "provisioning_tls", www_error: error })
        w.says("shop.demo.hortus.app", shop, { error }, "subdomain")
      }
    }
    tell()
    const once = [
      ...["日本語.jp", "www.日本語.jp"].map((name) => `Shop (${name}): ${domainErrorText("acme_failed")}`),
      `Shop (shop.demo.hortus.app): ${addressErrorText("acme_failed")}`,
    ]
    expect(w.notices()).toEqual(once)
    vi.setSystemTime(Date.now() + 24 * HOUR - 1)
    tell()
    expect(w.notices()).toEqual(once)
    vi.setSystemTime(Date.now() + 1)
    tell()
    expect(w.notices()).toHaveLength(6)
    expect(w.notices(w.bob)).toEqual([])
    expect(w.ctx.db.all("SELECT * FROM relay_alerts")).toHaveLength(3)
  })

  test("DNS that isn't right yet is shown but not reported", () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "mybrand.net", { www_redirect: 1, www_status: "pending_dns" })
    for (const error of ["dns_txt_missing", "dns_target_mismatch", "dns_mixed_ips", "domain_in_use"] as const) {
      w.says("mybrand.net", shop, { status: "pending_dns", error, www_status: "pending_dns", www_error: error })
      expect(w.domain(shop)).toMatchObject({ error, www_error: error })
    }
    expect(w.notices()).toEqual([])
  })

  test.each([
    ["blocked", "blocked_domain"],
    ["error", "domain_reclaimed"],
    ["error", "duplicate_domain"],
    ["paused_quota", "quota_exceeded"],
  ] as const)("a domain that the relay stops serving (%s, %s) is reported, once a day", (status, error) => {
    const w = domainWorld()
    const shop = w.add("Shop")
    for (let i = 0; i < 2; i++) {
      w.put(shop, "mybrand.net", { status: "active" })
      w.says("mybrand.net", shop, { status, error })
    }
    expect(w.notices()).toEqual([`Shop (mybrand.net): ${domainErrorText(error)}`])
  })

  test("a www address that is blocked or taken over is reported, while the domain itself goes on", () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "mybrand.net", { www_redirect: 1, www_status: "active" })
    w.says("mybrand.net", shop, { www_status: "error", www_error: "blocked_domain" })
    w.says("mybrand.net", shop, { www_status: "error", www_error: "blocked_domain", message: "again" })
    expect(w.notices()).toEqual([`Shop (www.mybrand.net): ${domainErrorText("blocked_domain")}`])
    expect(w.domain(shop)).toMatchObject({ status: "active", www_status: "error", www_error: "blocked_domain" })
  })

  test("a www address that has become an app's address is reported with what to do about it", () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "mybrand.net", { www_redirect: 1, www_status: "active" })
    w.says("mybrand.net", shop, { www_status: "error", www_error: "invalid_domain" })
    expect(w.notices()).toEqual([expect.stringMatching(/^Shop \(www\.mybrand\.net\): This name can't redirect.*Turn the redirect from www off\./)])
  })

  test("every error code has a sentence in plain words", () => {
    for (const error of DOMAIN_ERRORS) expect(domainErrorText(error), error).toMatch(/^[A-Z].*\.$/)
    expect(wwwErrorText("domain_reclaimed")).toMatch(/turn the redirect from www off and on again\.$/)
    expect(new Set(DOMAIN_ERRORS.map((error: DomainError) => domainErrorText(error))).size).toBe(DOMAIN_ERRORS.length)
  })
})

describe("setting a custom domain", () => {
  test("a Workspace Admin sets, changes and removes it, typed as people write it", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    const set = (domain: string, wwwRedirect?: boolean) => w.problem("PUT", `${shop}/domain`, { domain, wwwRedirect })
    expect(await set(" 日本語.JP ")).toBe("ok")
    expect(w.domain(shop)).toEqual({ ...UNKNOWN, site_id: shop, domain: "xn--wgv71a119e.jp", www_redirect: 0, status: "pending_dns", www_status: "disabled" })
    w.says("xn--wgv71a119e.jp", shop, { cert_not_after: NOON, observed })
    const active = w.domain(shop)!
    expect(await set("日本語.jp")).toBe("ok")
    expect(w.domain(shop)).toEqual(active)
    expect(await set("日本語.jp", true)).toBe("ok")
    expect(w.domain(shop)).toEqual({ ...active, www_redirect: 1, www_status: "pending_dns" })
    w.says("xn--wgv71a119e.jp", shop, { www_status: "active", observed_www })
    expect(await set("日本語.jp", false)).toBe("ok")
    expect(w.domain(shop)).toEqual(active)
    expect(await set("mybrand.net", true)).toBe("ok")
    expect(w.domain(shop)).toEqual({ ...UNKNOWN, site_id: shop, domain: "mybrand.net", www_redirect: 1, status: "pending_dns", www_status: "pending_dns" })
    expect(await w.problem("DELETE", `${shop}/domain`)).toBe("ok")
    expect(w.domain(shop)).toBeUndefined()
    expect(await w.problem("DELETE", `${shop}/domain`)).toBe("ok")
  })

  test("an app that is off gets its domain when it is turned on", async () => {
    const w = domainWorld()
    const off = w.add("Off", { enabled: false })
    expect(await w.problem("PUT", `${off}/domain`, { domain: "off.net", wwwRedirect: true })).toBe("ok")
    expect(w.domain(off)).toMatchObject({ status: "paused_disabled", www_status: "disabled" })
    await w.api().json("POST", `/api/web-sites/${off}/enabled`, { enabled: true })
    expect(w.domain(off)).toMatchObject({ status: "pending_dns", www_status: "pending_dns" })
  })

  test("a www redirect that is changed while the domain is paused leaves it paused", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "mybrand.net", { status: "blocked", error: "blocked_domain" })
    expect(await w.problem("PUT", `${shop}/domain`, { domain: "mybrand.net", wwwRedirect: true })).toBe("ok")
    expect(w.domain(shop)).toMatchObject({ status: "blocked", error: "blocked_domain", www_redirect: 1, www_status: "disabled" })
  })

  test("nobody but the workspace's admins may touch or check it, and others don't learn that the app exists", async () => {
    const w = domainWorld()
    w.connect()
    const shop = w.add("Shop")
    w.put(shop, "mybrand.net")
    w.reply()()
    const before = w.domain(shop)
    const attempts = [
      ["PUT", "domain", { domain: "evil.net" }],
      ["DELETE", "domain"],
      ["POST", "domain/resume"],
      ["POST", "domain/check"],
    ] as const
    for (const [method, path, body] of attempts) {
      const as = (user: typeof w.bob) => status(w.api(user).json(method, `/api/web-sites/${shop}/${path}`, body))
      expect(await as(w.bob)).toBe(403)
      expect(await as(w.carol)).toBe(404)
      expect(await status(w.api().json(method, `/api/web-sites/site_gone/${path}`, body))).toBe(404)
      expect((await client(w.ctx)(method, `/api/web-sites/${shop}/${path}`, body)).status).toBe(401)
    }
    expect(w.domain(shop)).toEqual(before)
    expect(w.asked).toEqual([])
  })

  test("a name that can't be a custom domain is refused, this server's own names among them", () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.ctx.config.console.base_url = "https://hortus.brand.dev"
    const own = ["hortus.brand.dev", "relay.hortus.me"]
    for (const domain of [...own, ...own.map((name) => `x.${name}`), "x.demo.hortus.app", "shop.test", "https://mybrand.net", "mybrand"]) {
      expect(() => setSiteDomain(w.ctx, w.alice, shop, { domain, wwwRedirect: false }), domain).toThrow(expect.objectContaining({ status: 400 }))
    }
    expect(w.domain(shop)).toBeUndefined()
    setSiteDomain(w.ctx, w.alice, shop, { domain: "brand.dev", wwwRedirect: true })
    expect(w.domain(shop)).toMatchObject({ domain: "brand.dev" })
  })

  test("a Workspace Admin sees the records a domain needs before saving it, and nobody else does", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    const records = (domain: string, www = false, user = w.alice) =>
      w.api(user).json("GET", `/api/web-sites/${shop}/domain-records?domain=${encodeURIComponent(domain)}&www=${www}`)
    const before = await records("Mybrand.net")
    expect(before).toMatchObject({ domain: "mybrand.net", dns: { txt: { name: "_hortus-verify.mybrand.net" } } })
    expect(w.domain(shop)).toBeUndefined()
    expect(await w.problem("PUT", `${shop}/domain`, { domain: "mybrand.net" })).toBe("ok")
    const saved = (await w.api().json<Snapshot>("GET", "/api/snapshot")).webSites.find(({ id }) => id === shop)!
    expect(saved.relay!.customDomain!.dns).toEqual((before as { dns: unknown }).dns)
    expect(await status(records("relay.hortus.me"))).toBe(400)
    expect(await status(records("mybrand.net", false, w.bob))).toBe(403)
    expect(await status(records("mybrand.net", false, w.carol))).toBe(404)
    w.ctx.db.run("UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", shop)
    expect(await status(records("mybrand.net"))).toBe(409)
  })

  test("one domain belongs to one app, and www addresses clash with custom domains in both directions, paused or not", async () => {
    const w = domainWorld()
    const [shop, blog] = [w.add("Shop"), w.add("Blog")]
    const other = addWebSite(w.ctx, w.aliceWs, { subdomain: "secret", visibility: "public" })
    const set = (siteId: string, domain: string, wwwRedirect = false) => w.problem("PUT", `${siteId}/domain`, { domain, wwwRedirect })
    w.put(other, "mybrand.net", { www_redirect: 1, status: "paused_disabled" })
    expect(await set(shop, "mybrand.net")).toEqual([409, "conflict", expect.stringContaining("Another app on this server already uses mybrand.net.")])
    expect(await set(shop, "www.mybrand.net")).toEqual([409, "conflict", expect.stringContaining("www.mybrand.net already redirects to another app")])
    w.put(other, "mybrand.net", { www_redirect: 0 })
    expect(await set(shop, "www.mybrand.net")).toBe("ok")
    expect(await set(other, "mybrand.net", true)).toEqual([409, "conflict", expect.stringContaining("already uses www.mybrand.net")])
    expect(await set(blog, "shop.mybrand.net", true)).toBe("ok")
    for (const [, , message] of [await set(shop, "mybrand.net"), await set(other, "mybrand.net", true)] as [number, string, string][]) {
      expect(message).not.toMatch(/secret|Shop|Blog/)
    }
    expect(await set(shop, "mybrand.org", true)).toBe("ok")
    expect(await set(shop, "www.mybrand.org")).toBe("ok")
  })

  test.each([
    [
      "the app is private",
      (w: ReturnType<typeof domainWorld>, id: string) => w.ctx.db.run("UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", id),
      "open to anyone",
    ],
    ["web hosting is off", (w: ReturnType<typeof domainWorld>) => (w.ctx.config.web.base_domain = null), "."],
    ["the server uses no relay", (w: ReturnType<typeof domainWorld>) => (w.ctx.config.relay.enabled = false), "Custom domains need a Relay"],
    ["the server never joined a relay", (w: ReturnType<typeof domainWorld>) => w.ctx.db.run("DELETE FROM relay_enrollments"), "Custom domains need a Relay"],
    [
      "the relay may not serve public apps",
      (w: ReturnType<typeof domainWorld>) => (w.ctx.config.relay.l7_public_edge = false),
      "only while the Relay may serve public apps",
    ],
    ["the relay can't", (w: ReturnType<typeof domainWorld>) => w.connect(WITHOUT), "doesn't serve custom domains"],
    ["the plan has none", (w: ReturnType<typeof domainWorld>) => savePolicy(w.ctx, { custom_domains_allowed: false }), "plan doesn't include custom domains"],
  ])("it is refused, and can't be turned back on, while %s, but can always be removed", async (_, happens, why) => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "mybrand.net", { status: "paused_disabled" })
    happens(w, shop)
    const refused = [409, expect.any(String), expect.stringContaining(why)]
    expect(await w.problem("PUT", `${shop}/domain`, { domain: "other.net" })).toEqual(refused)
    expect(await w.problem("POST", `${shop}/domain/resume`)).toEqual(refused)
    expect(w.domain(shop)).toMatchObject({ domain: "mybrand.net", status: "paused_disabled" })
    expect(await w.problem("DELETE", `${shop}/domain`)).toBe("ok")
    expect(w.domain(shop)).toBeUndefined()
  })

  test.each([
    [0, 48],
    [3, 3],
    [60, 48],
  ])("with a limit of %i in the plan, the server has at most %i in use, and a paused one doesn't count", async (max_custom_domains, limit) => {
    const w = domainWorld({ policy: { max_custom_domains } })
    const ids = Array.from({ length: limit + 1 }, (_, i) => w.add(`App${i}`))
    ids.slice(0, limit).forEach((id, i) => w.put(id, `brand${i}.net`))
    const last = () => w.problem("PUT", `${ids[limit]}/domain`, { domain: "last.net" })
    expect(await last()).toEqual([409, "conflict", expect.stringContaining(`all ${limit} custom domains`)])
    expect(await w.problem("PUT", `${ids[0]}/domain`, { domain: "renamed.net" })).toBe("ok")
    await w.api().json("POST", `/api/web-sites/${ids[0]}/enabled`, { enabled: false })
    expect(await last()).toBe("ok")
    await w.api().json("POST", `/api/web-sites/${ids[0]}/enabled`, { enabled: true })
    expect(w.domain(ids[0]!)).toMatchObject({ status: "paused_disabled" })
    expect(await w.problem("POST", `${ids[0]}/domain/resume`)).toEqual([409, "conflict", expect.stringContaining(`all ${limit} custom domains`)])
    expect(buildRoutes(w.ctx, ALL).web_sites.filter(({ custom_domain }) => custom_domain)).toHaveLength(limit)
  })

  test("a domain that the relay stopped is turned back on by hand, with nothing left of the old state", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    for (const status of ["paused_quota", "blocked", "error", "paused_disabled"] as const) {
      w.put(shop, "mybrand.net", { status, error: "domain_reclaimed", message: "Gone.", www_redirect: 1, observed: "{}", checked_at: NOON })
      expect(await w.problem("POST", `${shop}/domain/resume`)).toBe("ok")
      expect(w.domain(shop)).toMatchObject({ ...UNKNOWN, status: "pending_dns", www_status: "pending_dns" })
    }
    w.says("mybrand.net", shop)
    expect(await w.problem("POST", `${shop}/domain/resume`)).toBe("ok")
    expect(w.domain(shop)).toMatchObject({ status: "active" })
    w.ctx.db.run("UPDATE workspace_web_sites SET enabled = 0 WHERE id = ?", shop)
    expect(await w.problem("POST", `${shop}/domain/resume`)).toEqual([409, "conflict", expect.stringContaining("Turn it on first")])
    expect(await w.problem("POST", `${w.add("Plain")}/domain/resume`)).toEqual([409, "conflict", expect.stringContaining("no custom domain")])
  })

  test("a domain that the server's own names have come to cover since can't be turned back on", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "shop.mybrand.net", { status: "paused_disabled" })
    w.ctx.config.web.base_domain = "mybrand.net"
    expect(await w.problem("POST", `${shop}/domain/resume`)).toEqual([400, "invalid", expect.stringContaining("the addresses under mybrand.net")])
    expect(w.domain(shop)).toMatchObject({ status: "paused_disabled" })
  })
})

describe("the web base domain as a custom domain", () => {
  const BASE = "demo.hortus.app"

  test("one app can have it like any other custom domain, but without the redirect from www", async () => {
    const w = domainWorld()
    const [shop, blog] = [w.add("Shop"), w.add("Blog")]
    const set = (siteId: string, wwwRedirect: boolean) => w.problem("PUT", `${siteId}/domain`, { domain: BASE, wwwRedirect })
    expect(await set(shop, true)).toEqual([400, "invalid", expect.stringContaining("change its address to www")])
    expect(await status(w.api().json("GET", `/api/web-sites/${shop}/domain-records?domain=${BASE}&www=true`))).toBe(400)
    expect(await w.api().json("GET", `/api/web-sites/${shop}/domain-records?domain=${BASE}&www=false`)).toMatchObject({
      dns: { txt: { name: `_hortus-verify.${BASE}` } },
    })
    expect(await set(shop, false)).toBe("ok")
    expect(w.domain(shop)).toMatchObject({ domain: BASE, status: "pending_dns", www_status: "disabled" })
    expect(await set(shop, true)).toEqual([400, "invalid", expect.any(String)])
    expect(await set(blog, false)).toEqual([409, "conflict", expect.stringContaining("already uses")])
  })

  test("a redirect from before the web base domain changed stays, doesn't stop other changes, and can be turned off", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "mybrand.net", { www_redirect: 1, status: "active", www_status: "error", www_error: "invalid_domain" })
    w.ctx.config.web.base_domain = "mybrand.net"
    const edit = (changes: object) =>
      w.api().json("PUT", `/api/web-sites/${shop}`, { ...siteInput(w.site(shop).port, { name: "Shop", subdomain: "shop" }), enabled: true, ...changes })
    await edit({ name: "Store" })
    await edit({ name: "Store", subdomain: "www" })
    expect(w.domain(shop)).toMatchObject({ status: "active", www_redirect: 1, www_status: "error" })
    expect(await w.problem("POST", `${shop}/domain/pause`)).toBe("ok")
    expect(await w.problem("POST", `${shop}/domain/resume`)).toBe("ok")
    expect(w.domain(shop)).toMatchObject({ status: "pending_dns", www_redirect: 1 })
    expect(await w.problem("PUT", `${shop}/domain`, { domain: "mybrand.net", wwwRedirect: false })).toBe("ok")
    expect(w.domain(shop)).toMatchObject({ status: "pending_dns", www_redirect: 0, www_status: "disabled" })
  })
})

describe("checking a domain now", () => {
  function checking(perMinute = 60) {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "mybrand.net")
    useFakeTime()
    w.connect(ALL, perMinute)
    w.reply()()
    return { ...w, shop, check: (id = shop) => w.problem("POST", `${id}/domain/check`) }
  }
  const refusal = (code: string) => () => Promise.reject(new RequestError("refused", "no", code))

  test("the relay's answer is stored like a report", async () => {
    const w = checking()
    w.relay.answer = async () => full({ status: "pending_dns", error: "dns_mixed_ips", message: "Two.", observed })
    expect(await w.check()).toBe("ok")
    expect(w.asked).toEqual([{ site_id: w.shop, custom_domain: "mybrand.net" }])
    expect(w.domain(w.shop)).toMatchObject({ error: "dns_mixed_ips", message: "Two.", observed: JSON.stringify(observed), checked_at: NOON })
  })

  test("an app is checked at most every 5 seconds, and the server within the relay's limit", async () => {
    const w = checking(6)
    const others = ["b", "c"].map((name) => {
      const id = w.add(name)
      w.put(id, `${name}.net`)
      return id
    })
    w.reply()()
    const busy = [429, "rate_limited", expect.stringContaining("Try again in a few seconds.")]
    expect(await w.check()).toBe("ok")
    expect(await w.check()).toEqual(busy)
    await advance(4_999)
    expect(await w.check()).toEqual(busy)
    await advance(1)
    expect(await w.check()).toBe("ok")
    expect(await w.check(others[0])).toEqual(busy)
    await advance(5_000)
    expect(await w.check(others[0])).toBe("ok")
    expect(await w.check(others[1])).toEqual(busy)
    expect(w.asked).toHaveLength(3)
  })

  test("the relay is asked only once it has answered the routes with this domain, and never about a paused one", async () => {
    const w = checking()
    const later = (code: string) => [503, code, expect.stringMatching(/Try again in a moment\.$/)]
    w.relay.current!.routesUnanswered = true
    expect(await w.check()).toEqual(later("relay_unavailable"))
    w.relay.current!.routesUnanswered = false
    w.relay.current!.closing = true
    expect(await w.check()).toEqual(later("relay_unavailable"))
    w.connect()
    expect(await w.check()).toEqual(later("relay_unavailable"))
    w.relay.current = null
    expect(await w.check()).toEqual(later("relay_unavailable"))
    w.connect()
    w.reply([], [{ site_id: w.shop, subdomain: "shop", reason: "invalid_host" }])()
    expect(await w.check()).toEqual([409, "conflict", expect.stringContaining("doesn't serve this app")])
    w.put(w.shop, "mybrand.net", { status: "error", error: "domain_reclaimed" })
    expect(await w.check()).toEqual([409, "conflict", expect.stringContaining("Activate it first")])
    expect(await w.check(w.add("Plain"))).toEqual([409, "conflict", expect.stringContaining("no custom domain")])
    expect(w.asked).toEqual([])
  })

  test.each([
    ["rate_limited", 429, "rate_limited"],
    ["unknown_site", 409, "conflict"],
    ["invalid_request", 502, "check_failed"],
    ["custom_domains_unsupported", 502, "check_failed"],
    ["brand_new_code", 502, "check_failed"],
  ])("a refusal (%s) changes nothing about the domain and says what to do", async (code, statusCode, ours) => {
    const w = checking()
    const before = w.domain(w.shop)
    w.relay.answer = refusal(code)
    expect(await w.check()).toEqual([statusCode, ours, expect.stringMatching(/\.$/)])
    expect(w.domain(w.shop)).toEqual(before)
  })

  function pending() {
    const w = checking()
    let answer: (report: Report) => void
    w.relay.answer = () => new Promise((resolve) => (answer = resolve))
    const asked = w.check()
    const answered = async (changes: Partial<Report>) => {
      await vi.waitUntil(() => w.asked.length === 1)
      answer(full(changes))
      return asked
    }
    const sent = vi.waitUntil(() => w.asked.length === 1)
    return { ...w, sent, answered }
  }

  test.each([
    ["on a connection that is no longer the current one", (w: ReturnType<typeof pending>) => void w.connect()],
    ["while newer routes are unanswered", (w: ReturnType<typeof pending>) => void (w.relay.current!.routesUnanswered = true)],
  ])("of an answer that arrives %s, only the DNS results count", async (_, happens) => {
    const w = pending()
    await w.sent
    w.says("mybrand.net", w.shop, { cert_not_after: NOON })
    const before = w.domain(w.shop)!
    happens(w)
    expect(await w.answered({ status: "pending_dns", error: "dns_txt_missing", message: "Old.", observed, checked_at: "2026-01-01T00:00:00Z" })).toBe("ok")
    expect(w.domain(w.shop)).toEqual({ ...before, observed: JSON.stringify(observed) })
  })

  test.each([
    ["removed", (w: ReturnType<typeof pending>) => w.api().json("DELETE", `/api/web-sites/${w.shop}/domain`)],
    ["replaced", (w: ReturnType<typeof pending>) => w.api().json("PUT", `/api/web-sites/${w.shop}/domain`, { domain: "new.net" })],
    ["paused with its app", (w: ReturnType<typeof pending>) => w.api().json("POST", `/api/web-sites/${w.shop}/enabled`, { enabled: false })],
  ])("an answer about a domain that was %s meanwhile is dropped", async (_, happens) => {
    const w = pending()
    await w.sent
    await happens(w)
    const before = w.domain(w.shop)
    expect(await w.answered({ status: "active", observed })).toBe("ok")
    expect(w.domain(w.shop)).toEqual(before)
  })
})

describe("what the Console gets", () => {
  const view = async (w: ReturnType<typeof domainWorld>, id: string, user = w.alice) =>
    (await w.api(user).json<Snapshot>("GET", "/api/snapshot")).webSites.find((one) => one.id === id)!.relay
  const noCertificate = (name: string) => ({ name, validUntil: null, sha256: null, isOrdering: false, error: null, retryAt: null })

  test("the DNS records to set, with the proof that the protocol's test vector gives", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    const edge_dns_targets = {
      cname_target: "edge.hortus.me",
      ipv4: ["198.51.100.1"],
      ipv6: ["2001:db8::1"],
      acme_account_uri: "https://ca.example.dev/acct/1",
      caa_identities: ["ca.example.dev"],
    }
    savePolicy(w.ctx, { edge_dns_targets })
    w.put(shop, "mybrand.net", { www_redirect: 1, www_status: "pending_dns" })
    expect(await view(w, shop)).toEqual({
      rejected: null,
      edge: null,
      certificate: noCertificate("shop.demo.hortus.app"),
      customDomain: {
        domain: "mybrand.net",
        unicodeDomain: "mybrand.net",
        wwwRedirect: true,
        status: "pending_dns",
        wwwStatus: "pending_dns",
        error: null,
        wwwError: null,
        message: null,
        certNotAfter: null,
        observed: null,
        observedWww: null,
        checkedAt: null,
        dns: {
          txt: { name: "_hortus-verify.mybrand.net", value: "hortus-verify=Ag5yEaayXy74fV8gI1ztdw" },
          cnameTarget: "edge.hortus.me",
          ipv4: ["198.51.100.1"],
          ipv6: ["2001:db8::1"],
          acmeAccountUri: "https://ca.example.dev/acct/1",
          caaIdentities: ["ca.example.dev"],
        },
      },
    })
  })

  test("everything that the relay reported, and a name in its own script", async () => {
    const w = domainWorld()
    const shop = w.add("Shop")
    w.put(shop, "xn--wgv71a119e.jp", { www_redirect: 1, www_status: "pending_dns" })
    const cert = { cert_not_after: NOON }
    w.says("xn--wgv71a119e.jp", shop, {
      ...cert,
      error: "txt_expiring",
      message: "Soon.",
      www_status: "active",
      observed,
      observed_www,
    })
    w.says("shop.demo.hortus.app", shop, { ...cert, error: "acme_failed", message: "Later." }, "subdomain")
    const dns = { cname: null, a: ["198.51.100.9"], aaaa: [], unexpectedIps: [], caaWarning: null }
    expect(await view(w, shop)).toMatchObject({
      certificate: null,
      edge: { status: "active", error: "acme_failed", message: "Later.", certNotAfter: NOON },
      customDomain: {
        unicodeDomain: "日本語.jp",
        status: "active",
        error: "txt_expiring",
        message: "Soon.",
        certNotAfter: NOON,
        observed: { ...dns, txtMatched: true },
        observedWww: { ...dns, cname: "edge.example.dev", a: [] },
        checkedAt: NOON,
        dns: { cnameTarget: null, ipv4: [], ipv6: [], acmeAccountUri: null, caaIdentities: [] },
      },
    })
    w.reply([], [{ site_id: shop, subdomain: "shop", reason: "invalid_host" }])()
    expect(await view(w, shop)).toMatchObject({ rejected: "invalid_host", edge: null })
  })

  test("nothing about a relay that isn't in use, except a domain that is still set", async () => {
    const w = domainWorld()
    const [shop, blog] = [w.add("Shop"), w.add("Blog")]
    w.put(shop, "mybrand.net")
    expect(await view(w, blog)).toEqual({ rejected: null, edge: null, certificate: noCertificate("blog.demo.hortus.app"), customDomain: null })
    w.ctx.config.relay.enabled = false
    expect(await view(w, blog)).toBeNull()
    expect(await view(w, shop)).toMatchObject({ customDomain: { domain: "mybrand.net" } })
    w.ctx.db.run("DELETE FROM relay_enrollments")
    expect(await view(w, shop)).toBeNull()
  })
})
