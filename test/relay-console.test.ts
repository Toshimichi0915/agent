import { X509Certificate } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { editConfig, editConfigFile, savedConfig } from "../src/daemon/config.ts"
import type { Ctx } from "../src/daemon/context.ts"
import { createConsoleSession } from "../src/daemon/core/auth.ts"
import { markVisit } from "../src/daemon/core/visits.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { finishEnrollment, relayStatus, relayView, turnRelay } from "../src/daemon/relay/admin.ts"
import { acceptAcmeTerms, acmeAccount, beginEnrollment, saveAcmeAccountUrl, savePolicy } from "../src/daemon/relay/store.ts"
import { Runtime } from "../src/daemon/runtime.ts"
import { sshServerView } from "../src/daemon/ssh/server.ts"
import { setSiteDomain } from "../src/daemon/web/sites.ts"
import type { CaaRecords, LeftSetting, Snapshot } from "../src/shared/model.ts"
import { authorityFor } from "./acme-helpers.ts"
import { addWebSite, testContext, world } from "./helpers.ts"
import { advance, relayWorld, startClient, until, useFakeTime } from "./relay-helpers.ts"
import { issue, storeCertificate } from "./relay-visitors.ts"

vi.mock("node:dns/promises", () => import("./no-dns.ts"))

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => void vi.restoreAllMocks())

type Own = { console: string; web: string | null }

async function enrolled() {
  const { ctx, relay } = await relayWorld()
  const { console: console_, web, relay: use } = structuredClone(ctx.config)
  const directory = use.acme.directory_url
  editConfig(ctx, (config) => {
    config.console.base_url = console_.base_url
    config.web.base_domain = web.base_domain
    Object.assign(config.relay, { enabled: true, endpoint: use.endpoint, ca_bundle: use.ca_bundle })
    config.relay.acme.directory_url = directory
  })
  const people = world(ctx)
  const app = createApp(ctx)
  const as = (user: UserRow) => {
    const cookie = `__Host-hortus=${createConsoleSession(ctx, user.id, { address: "test", device: "test" })}`
    const headers = { origin: "https://demo.hortus.me", host: "demo.hortus.me", "x-hortus": "1", "content-type": "application/json", cookie }
    const call = (method: string, path: string, body?: unknown, env?: object) =>
      app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env)
    const snapshot = async (env?: object) => (await call("GET", "/api/snapshot", undefined, env)).json() as Promise<Snapshot>
    return { call, snapshot }
  }
  const connect = async () => {
    const client = startClient(ctx)
    await until(() => client.connectedSince && relay.active && client.current && !client.current.routesUnanswered)
    return client
  }
  const saved = () => JSON.parse(readFileSync(ctx.paths.config, "utf8"))
  return { ...people, relay, as, connect, saved }
}

function onChanged(ctx: Ctx, userId: string, look: () => void): void {
  const send = (event: string) => event === "changed" && look()
  ctx.runtime.streams.add({ userId, send } as unknown as Parameters<Ctx["runtime"]["streams"]["add"]>[0])
}

describe("relay settings", () => {
  const REQUESTS: [string, string, object | undefined][] = [
    ["PUT", "enabled", { enabled: false }],
    ["PATCH", "settings", { ssh: false }],
    ["POST", "terms", { directoryUrl: "https://localhost:1/directory" }],
    ["POST", "reconnect", undefined],
    ["POST", "certificates/retry", { name: "demo.hortus.me" }],
    ["GET", "caa", undefined],
  ]

  test.each(REQUESTS)("%s /api/admin/relay/%s is only for System Admins", async (method, path, body) => {
    const { ctx, as, alice, saved } = await enrolled()
    const before = saved()
    const response = await as(alice).call(method, `/api/admin/relay/${path}`, body)
    expect(response.status).toBe(403)
    expect(saved()).toEqual(before)
    expect(acmeAccount(ctx)).toBeUndefined()
  })

  test("only System Admins get the state of the relay, and nobody does on a server that was never enrolled", async () => {
    const { as, root, alice } = await enrolled()
    expect((await as(root).snapshot()).admin!.relay).toMatchObject({ instanceId: "demo", consoleHost: "demo.hortus.me", enabled: true })
    const snapshot = await as(alice).snapshot()
    expect(snapshot.admin).toBeNull()
    expect(JSON.stringify(snapshot)).not.toContain("localhost:")
    expect(relayView(testContext(), false)).toBeNull()
  })

  test("a choice is saved in hortusd.json and reaches the relay", async () => {
    const { ctx, relay, as, root, connect, saved } = await enrolled()
    await connect()
    expect((await as(root).call("PATCH", "/api/admin/relay/settings", { ssh: false })).status).toBe(200)
    expect(saved().relay).toMatchObject({ ssh_enabled: false, l7_public_edge: true, acme: { prefer_dns01_wildcard: true } })
    await until(() => relay.applied?.console.ssh_enabled === false)
    await as(root).call("PATCH", "/api/admin/relay/settings", { publicApps: false, sharedCertificate: false })
    expect(saved().relay).toMatchObject({ ssh_enabled: false, l7_public_edge: false, acme: { prefer_dns01_wildcard: false } })
    expect(relayView(ctx, false)!.settings).toEqual({ ssh: false, publicApps: false, sharedCertificate: false })
  })

  test("turning the relay off shows that it is being told", async () => {
    const { ctx, relay, as, root, connect } = await enrolled()
    await connect()
    relay.onUpgrade = () => "HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n"
    const connection = relay.active!
    relay.answersGoaway = false
    expect(await (await as(root).call("PUT", "/api/admin/relay/enabled", { enabled: false })).json()).toEqual({ restartNeeded: false, leaving: true })
    expect(relayView(ctx, false)).toMatchObject({ enabled: false, leavingSince: expect.any(String), certificates: [], terms: null })
    connection.socket.terminate()
  })

  test("the terms of a certificate authority are asked for until someone accepts them", async () => {
    const { ctx, as, root } = await enrolled()
    const directoryUrl = ctx.config.relay.acme.directory_url
    expect(relayView(ctx, false)!.terms).toEqual({ directoryUrl, name: "localhost:1", termsUrl: null })
    expect((await as(root).call("POST", "/api/admin/relay/terms", { directoryUrl: "https://another.test/directory" })).status).toBe(409)
    expect(relayView(ctx, false)!.terms).not.toBeNull()
    expect((await as(root).call("POST", "/api/admin/relay/terms", { directoryUrl })).status).toBe(200)
    expect(relayView(ctx, false)!.terms).toBeNull()
  })

  test("a System Admin who visits through the relay is told so, and one who doesn't isn't", async () => {
    const { as, root } = await enrolled()
    const socket = {}
    markVisit(socket, { purpose: "CONSOLE_HTTP", name: "demo.hortus.me", address: "203.0.113.7", port: 51234 })
    expect((await as(root).snapshot({ incoming: { socket } })).admin!.relay!.carriesThisVisit).toBe(true)
    expect((await as(root).snapshot({ incoming: { socket: {} } })).admin!.relay!.carriesThisVisit).toBe(false)
  })

  test("after an enrollment that changes names, the restart that is needed is shown with the address the Console moves to", async () => {
    const ctx = testContext()
    const publicKey = beginEnrollment(ctx, "relay.example.net", null)
    const answer = { instance_id: "demo", console_host: "demo.hortus.me", web_base_domain: "demo.hortus.app" }
    const result = { publicKey, relay: { endpoint: "relay.example.net", ca_bundle: null, spki_pin: null }, answer }
    await finishEnrollment(ctx, result, ctx.config.relay.acme.directory_url)
    expect(relayView(ctx, false)).toMatchObject({ enabled: false, restart: { enabled: true, consoleUrl: "https://demo.hortus.me" } })
    await turnRelay(ctx, false)
    expect(relayView(ctx, false)!.restart).toMatchObject({ enabled: false })
  })

  const RELAYS = { console: "https://demo.hortus.me", web: "demo.hortus.app" }
  test.each<[string, Own, Own, LeftSetting[]]>([
    [
      "both addresses were others",
      { console: "https://hortus.mine.net", web: "apps.mine.net" },
      RELAYS,
      [
        { setting: "console.base_url", value: "https://demo.hortus.me", former: "https://hortus.mine.net" },
        { setting: "web.base_domain", value: "demo.hortus.app", former: "apps.mine.net" },
      ],
    ],
    [
      "web hosting was off",
      { console: "http://localhost:7443", web: null },
      RELAYS,
      [
        { setting: "console.base_url", value: "https://demo.hortus.me", former: "http://localhost:7443" },
        { setting: "web.base_domain", value: "demo.hortus.app", former: null },
      ],
    ],
    [
      "the relay gives no domain for web apps, but there was one",
      { console: "http://localhost:7443", web: "apps.mine.net" },
      { ...RELAYS, web: null },
      [
        { setting: "console.base_url", value: "https://demo.hortus.me", former: "http://localhost:7443" },
        { setting: "web.base_domain", value: null, former: "apps.mine.net" },
      ],
    ],
    [
      "there is no domain for web apps, neither before nor after",
      { console: "http://localhost:7443", web: null },
      { ...RELAYS, web: null },
      [{ setting: "console.base_url", value: "https://demo.hortus.me", former: "http://localhost:7443" }],
    ],
    [
      "only the domain for web apps was another one",
      { console: "https://demo.hortus.me", web: "apps.mine.net" },
      RELAYS,
      [
        { setting: "console.base_url", value: "https://demo.hortus.me", former: undefined },
        { setting: "web.base_domain", value: "demo.hortus.app", former: "apps.mine.net" },
      ],
    ],
  ])("the settings that keep the relay's addresses are shown, with their former values until the restart: %s", async (_, own, given, left) => {
    const ctx = testContext()
    const directoryUrl = "https://localhost:1/directory"
    editConfig(ctx, (config) => {
      config.console.base_url = own.console
      config.web.base_domain = own.web
      config.relay.acme.directory_url = directoryUrl
    })
    const publicKey = beginEnrollment(ctx, "relay.example.net", null)
    const answer = { instance_id: "demo", console_host: new URL(given.console).hostname, web_base_domain: given.web }
    await finishEnrollment(ctx, { publicKey, relay: { endpoint: "relay.example.net", ca_bundle: null, spki_pin: null }, answer }, directoryUrl)
    expect(relayView(ctx, false)!.leftWhenOff).toEqual(left)
    await turnRelay(ctx, false)
    expect(relayView(ctx, false)!.leftWhenOff).toEqual(left)

    const restarted = { ...ctx, config: savedConfig(ctx.paths), runtime: new Runtime() }
    const unknown = left.filter(({ value }) => value).map(({ setting, value }) => ({ setting, value }))
    expect(relayView(restarted, false)!.leftWhenOff).toEqual(unknown)
    editConfigFile(ctx.paths, (config) => {
      config.console.base_url = "https://hortus.mine.net"
      config.web.base_domain = "apps.mine.net"
    })
    expect(relayStatus(ctx).relay!.leftWhenOff).toEqual([])
  })

  test("the addresses of a relay that was replaced never count as former values, but an address of one's own does", async () => {
    const ctx = testContext()
    const directoryUrl = "https://localhost:1/directory"
    const enroll = (console_host: string, web_base_domain: string | null) => {
      const publicKey = beginEnrollment(ctx, "relay.example.net", null)
      const result = {
        publicKey,
        relay: { endpoint: "relay.example.net", ca_bundle: null, spki_pin: null },
        answer: { instance_id: "demo", console_host, web_base_domain },
      }
      return finishEnrollment(ctx, result, directoryUrl)
    }
    const left = () => relayView(ctx, false)!.leftWhenOff
    editConfig(ctx, ({ console }) => void (console.base_url = "https://demo.hortus.me"))
    await enroll("demo.hortus.me", null)
    editConfig(ctx, ({ web }) => void (web.base_domain = "apps.mine.net"))
    for (const name of ["second", "third"]) {
      await enroll(`${name}.hortus.me`, `${name}.hortus.app`)
      expect(left()).toEqual([
        { setting: "console.base_url", value: `https://${name}.hortus.me`, former: undefined },
        { setting: "web.base_domain", value: `${name}.hortus.app`, former: "apps.mine.net" },
      ])
    }
    await enroll("fourth.hortus.me", null)
    expect(left()[1]).toEqual({ setting: "web.base_domain", value: null, former: "apps.mine.net" })
  })

  test("a setting that the relay doesn't support or refuses is marked, but only while connected", async () => {
    const { ctx, relay, connect } = await enrolled()
    relay.capabilities = ["tls_alpn01"]
    const answer = relay.onRoutes
    relay.onRoutes = (connection, routes) => {
      const control = connection.control.bind(connection)
      connection.control = (type, body) => control(type, type === "SYNC_ROUTES_ACK" ? { ...body, ssh_accepted: false } : body)
      answer(connection, routes)
    }
    const missing = () => Object.entries(relayView(ctx, false)!.features).flatMap(([feature, { isOffered }]) => (isOffered === false ? [feature] : []))
    expect(missing()).toEqual([])
    await connect()
    expect(missing().sort()).toEqual(["customDomains", "publicApps", "sharedCertificate", "ssh"])
    expect(sshServerView(ctx)!.relay).toBeNull()
  })

  test("the shared certificate isn't listed where the relay doesn't support it, because each app then gets its own", async () => {
    const { ctx, relay, connect } = await enrolled()
    const names = () => relayView(ctx, false)!.certificates.map(({ name }) => name)
    expect(names()).toEqual(["demo.hortus.me", "*.demo.hortus.app"])
    relay.capabilities = ["tls_alpn01", "l7_public_edge"]
    await connect()
    expect(names()).toEqual(["demo.hortus.me"])
  })

  test("the snapshot doesn't read hortusd.json", async () => {
    const { ctx, as, root } = await enrolled()
    writeFileSync(ctx.paths.config, "not JSON")
    expect((await as(root).snapshot()).admin!.relay).toMatchObject({ instanceId: "demo", restart: null })
  })
})

describe("the advanced settings of the relay", () => {
  const patch = async ({ as, root }: Awaited<ReturnType<typeof enrolled>>, settings: object) => {
    const response = await as(root).call("PATCH", "/api/admin/relay/settings", settings)
    return { status: response.status, message: ((await response.json()) as { error?: { message: string } }).error?.message }
  }

  test("are shown and saved, and an empty path or pin removes the setting", async () => {
    const w = await enrolled()
    const { caBundle, directoryUrl } = relayView(w.ctx, false)!.advanced
    expect(relayView(w.ctx, false)!.advanced).toEqual({ directoryUrl, directoryCaBundle: null, spkiPin: null, caBundle, allowPrivateAddresses: false })
    const pin = w.relay.pin
    expect(await patch(w, { spkiPin: pin.toUpperCase(), directoryCaBundle: caBundle, allowPrivateAddresses: true })).toMatchObject({ status: 200 })
    expect(w.saved().relay).toMatchObject({ spki_pin: pin, allow_private_endpoint: true, acme: { ca_bundle: caBundle } })
    expect(await patch(w, { spkiPin: "", directoryCaBundle: "  " })).toMatchObject({ status: 200 })
    expect(relayView(w.ctx, false)!.advanced).toMatchObject({ directoryCaBundle: null, spkiPin: null, caBundle, allowPrivateAddresses: true })
  })

  test("another certificate authority asks for its own terms, and the former one's consent is kept", async () => {
    const w = await enrolled()
    const former = w.ctx.config.relay.acme.directory_url
    acceptAcmeTerms(w.ctx, former)
    expect(relayView(w.ctx, false)!.terms).toBeNull()
    expect(await patch(w, { directoryUrl: "https://localhost:1/other" })).toMatchObject({ status: 200 })
    expect(relayView(w.ctx, false)!.terms).toMatchObject({ directoryUrl: "https://localhost:1/other" })
    await patch(w, { directoryUrl: former })
    expect(relayView(w.ctx, false)!.terms).toBeNull()
  })

  test.each([
    [{ directoryUrl: "http://ca.test/directory" }, /https/],
    [{ spkiPin: "abc" }, /relay\.spki_pin/],
    [{ caBundle: "/nowhere.pem" }, /^Nothing was saved\. .*\/nowhere\.pem/],
    [{ directoryCaBundle: "/nowhere.pem" }, /^Nothing was saved\. .*\/nowhere\.pem/],
  ])("%j is refused and changes nothing, not even the other settings", async (wrong, message) => {
    const w = await enrolled()
    const before = w.saved()
    const answer = await patch(w, { ssh: false, ...wrong })
    expect(answer).toEqual({ status: 400, message: expect.stringMatching(message) })
    expect(w.saved()).toEqual(before)
    expect(w.ctx.config.relay.ssh_enabled).toBe(true)
  })

  test("a pin or CA certificate that the relay doesn't match is refused, and the connection stays", async () => {
    const w = await enrolled()
    const client = await w.connect()
    const { current } = client
    const before = w.saved()
    expect(await patch(w, { spkiPin: "0".repeat(64) })).toEqual({ status: 400, message: expect.stringMatching(/^Nothing was saved\. .*pin/s) })
    expect(await patch(w, { caBundle: null })).toEqual({ status: 400, message: expect.stringMatching(/^Nothing was saved\. /) })
    expect(w.saved()).toEqual(before)
    expect(client.current).toBe(current)
  })

  test("a pin is saved without a check while the relay can't be reached", async () => {
    const w = await enrolled()
    await w.relay.stop()
    expect(await patch(w, { spkiPin: "0".repeat(64) })).toMatchObject({ status: 200 })
  })

  test("a changed pin applies at once, with a new connection", async () => {
    const w = await enrolled()
    const client = await w.connect()
    const { current } = client
    expect(await patch(w, { spkiPin: w.relay.pin })).toMatchObject({ status: 200 })
    await until(() => client.current && client.current !== current)
  })
})

describe("what System Admins see on the relay page", () => {
  test("the relay's node, its features and what this server uses of them", async () => {
    const { ctx, relay, connect } = await enrolled()
    expect(relayView(ctx, false)).toMatchObject({ nodeId: null, rttMs: null, features: { publicApps: { isOffered: null, isUsed: false } } })
    ctx.config.relay.l7_public_edge = false
    await connect()
    expect(relayView(ctx, false)).toMatchObject({
      nodeId: "relay-tyo-01",
      tunnelPublicKey: relay.instances[0]!.publicKey,
      features: {
        ssh: { isOffered: true, isUsed: true },
        publicApps: { isOffered: true, isUsed: false },
        customDomains: { isOffered: true, isUsed: false },
        sharedCertificate: { isOffered: true, isUsed: true },
        appCertificates: { isOffered: true, isUsed: false },
      },
    })
  })

  test("the active apps of every workspace, oldest first, with their addresses and domains but nothing about how they run", async () => {
    const { ctx, alice, as, root, teamWs, aliceWs } = await enrolled()
    const newer = addWebSite(ctx, teamWs, { subdomain: "newer", created: "2026-02-01T00:00:00Z" })
    const older = addWebSite(ctx, aliceWs, { subdomain: "older", visibility: "public", created: "2026-01-01T00:00:00Z" })
    addWebSite(ctx, teamWs, { subdomain: "off", enabled: false })
    const over = addWebSite(ctx, teamWs, { subdomain: "over", enabled: false })
    ctx.db.run("UPDATE workspace_web_sites SET last_error = 'relay_quota_exceeded' WHERE id = ?", over)
    setSiteDomain(ctx, alice, older, { domain: "mybrand.net", wwwRedirect: true })
    ctx.db.run("UPDATE relay_domains SET status = 'paused_quota', error = 'quota_exceeded'")
    ctx.db.run("INSERT INTO relay_sites (site_id, edge_status, edge_cert_not_after) VALUES (?, 'active', '2027-01-01T00:00:00Z')", older)
    const { relay } = (await as(root).snapshot()).admin!
    expect(relay!.apps).toEqual([
      {
        id: older,
        name: "older",
        workspaceId: aliceWs,
        workspaceName: "alice-ws",
        created: "2026-01-01T00:00:00Z",
        visibility: "public",
        address: "older.demo.hortus.app",
        isServedByRelay: true,
        rejected: null,
        edge: { status: "active", error: null, message: null, certNotAfter: "2027-01-01T00:00:00Z" },
        customDomain: {
          domain: "mybrand.net",
          unicodeDomain: "mybrand.net",
          wwwRedirect: true,
          status: "paused_quota",
          wwwStatus: "pending_dns",
          error: "quota_exceeded",
          wwwError: null,
          message: null,
          certNotAfter: null,
          checkedAt: null,
        },
      },
      expect.objectContaining({ id: newer, workspaceName: "team-ws", visibility: "private", isServedByRelay: false, edge: null, customDomain: null }),
    ])
    expect(relay!.appsOverLimit).toMatchObject([{ id: over, name: "over" }])
    expect(relay!.usage).toEqual({ apps: { active: 2, limit: 256 }, customDomains: { active: 0, limit: 48 } })
    await turnRelay(ctx, false)
    expect(relayView(ctx, false)).toMatchObject({ apps: [], appsOverLimit: [] })
  })

  test("what the relay blocks and the targets for custom domains, once the relay has said so", async () => {
    const { ctx } = await enrolled()
    expect(relayView(ctx, false)).toMatchObject({ blocked: { addresses: [], domains: [] }, dnsTargets: null })
    savePolicy(ctx, {
      blocked_sni: [{ subdomain: "blog", reason: "abuse" }],
      blocked_domains: [{ domain: "mybrand.net", reason: "phishing" }],
      edge_dns_targets: { cname_target: "edge.test", ipv4: ["203.0.113.9"], ipv6: [], acme_account_uri: null, caa_identities: ["ca.test"] },
    })
    expect(relayView(ctx, false)).toMatchObject({
      blocked: { addresses: [{ subdomain: "blog", reason: "abuse" }], domains: [{ domain: "mybrand.net", reason: "phishing" }] },
      dnsTargets: { cnameTarget: "edge.test", ipv4: ["203.0.113.9"], ipv6: [], acmeAccountUri: null, caaIdentities: ["ca.test"] },
    })
  })

  test("the certificates in use with their fingerprints: one for all apps, or one for each app that this server serves", async () => {
    const { ctx, teamWs } = await enrolled()
    const certificate = await issue("*.demo.hortus.app")
    const sha256 = new X509Certificate(certificate.cert).fingerprint256
    const blog = addWebSite(ctx, teamWs, { subdomain: "blog" })
    addWebSite(ctx, teamWs, { subdomain: "shop", visibility: "public" })
    const listed = () => relayView(ctx, false)!.certificates.map(({ name, use, siteId, sha256 }) => ({ name, use, siteId, sha256 }))
    const ofConsole = { name: "demo.hortus.me", use: "console", siteId: null, sha256: null }
    const shared = { name: "*.demo.hortus.app", use: "all_apps", siteId: null }
    expect(listed()).toEqual([ofConsole, { ...shared, sha256: null }])
    ctx.config.relay.acme.prefer_dns01_wildcard = false
    expect(listed()).toEqual([ofConsole, { name: "blog.demo.hortus.app", use: "app", siteId: blog, sha256: null }])
    storeCertificate(ctx, "*.demo.hortus.app", certificate)
    expect(listed()).toEqual([ofConsole, { ...shared, sha256 }])
  })

  test("the CAA records that hortus relay caa prints, each with whose certificate authority it names", async () => {
    const { ctx, as, root } = await enrolled()
    const { acme } = await authorityFor(ctx, { txt: () => [], open: () => expect.fail("nothing is validated here") })
    const failed = await as(root).call("GET", "/api/admin/relay/caa")
    expect(failed.status).toBe(409)
    acceptAcmeTerms(ctx)
    saveAcmeAccountUrl(ctx, `${new URL(acme.directoryUrl).origin}/account/7`)
    savePolicy(ctx, {
      edge_dns_targets: { cname_target: null, ipv4: [], ipv6: [], acme_account_uri: "https://relay-ca.test/account/1", caa_identities: ["relay-ca.test"] },
    })
    const { records } = (await (await as(root).call("GET", "/api/admin/relay/caa")).json()) as CaaRecords
    expect(records.map(({ name, authority }) => `${name} ${authority}`)).toEqual([
      "demo.hortus.me server",
      "demo.hortus.app server",
      "demo.hortus.app server",
      "demo.hortus.app relay",
    ])
  })
})

describe("open Consoles are told at once", () => {
  async function watched(look: (ctx: Ctx) => unknown) {
    const w = await enrolled()
    const seen: unknown[] = []
    onChanged(w.ctx, w.root.id, () => void seen.push(look(w.ctx)))
    return { ...w, seen }
  }

  test("when the connection is there, and when it fails", async () => {
    const { relay, connect, seen } = await watched((ctx) => (({ connectedSince, problem }) => problem ?? !!connectedSince)(relayView(ctx, false)!))
    await connect()
    expect(seen.at(-1)).toBe(true)
    relay.onUpgrade = () => "HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n"
    relay.active!.socket.terminate()
    await until(() => /^The connection to the Relay was lost/.test(String(seen.at(-1))))
  })

  test("when the round trip is first known, but only those of System Admins", async () => {
    const { ctx, relay, alice, connect, seen } = await watched((ctx) => relayView(ctx, false)!.rttMs)
    useFakeTime()
    relay.sendsHeartbeats = false
    await connect()
    await advance(14_000)
    const others = vi.fn()
    onChanged(ctx, alice.id, others)
    await advance(1000)
    await until(() => typeof seen.at(-1) === "number")
    expect(others).not.toHaveBeenCalled()
  })

  test("when a certificate can't be had", async () => {
    const { ctx, connect, seen } = await watched((ctx) => relayView(ctx, false)!.certificates[0]!.error)
    acceptAcmeTerms(ctx, ctx.config.relay.acme.directory_url)
    await connect()
    await until(() => seen.at(-1) === "unreachable")
  })
})

describe("what a workspace sees", () => {
  async function shop() {
    const w = await enrolled()
    const site = addWebSite(w.ctx, w.teamWs, { subdomain: "shop", visibility: "public" })
    setSiteDomain(w.ctx, w.alice, site, { domain: "mybrand.net", wwwRedirect: false })
    const set = (status: string) => w.ctx.db.run("UPDATE relay_domains SET status = ? WHERE site_id = ?", status, site)
    const seenBy = async (user: UserRow) => (await w.as(user).snapshot()).webSites.find(({ id }) => id === site)!
    return { ...w, site, set, seenBy }
  }

  test("a Workspace Admin gets the custom domain with its DNS records, and a member only the address once it works", async () => {
    const { alice, bob, set, seenBy } = await shop()
    expect((await seenBy(alice)).relay!.customDomain).toMatchObject({
      domain: "mybrand.net",
      status: "pending_dns",
      dns: { txt: { name: "_hortus-verify.mybrand.net" } },
    })
    expect(await seenBy(bob)).toMatchObject({ customAddress: null, relay: { rejected: null, edge: null, certificate: null, customDomain: null } })
    set("active")
    expect(await seenBy(bob)).toMatchObject({
      customAddress: { domain: "mybrand.net", unicodeDomain: "mybrand.net" },
      relay: { edge: null, certificate: null, customDomain: null },
    })
  })

  test("a custom domain isn't offered as an address while the relay is off", async () => {
    const { ctx, bob, set, seenBy } = await shop()
    set("active")
    await turnRelay(ctx, false)
    expect((await seenBy(bob)).customAddress).toBeNull()
  })

  test("everyone in the workspace sees that the relay refuses an app", async () => {
    const { ctx, site, bob, seenBy } = await shop()
    ctx.db.run(
      "INSERT INTO relay_sites (site_id, rejection) VALUES (?, 'invalid_host') ON CONFLICT (site_id) DO UPDATE SET rejection = excluded.rejection",
      site,
    )
    expect((await seenBy(bob)).relay!.rejected).toBe("invalid_host")
  })

  test("everyone in a workspace learns how the relay serves apps, and nobody else", async () => {
    const { as, alice, bob, carol } = await shop()
    for (const member of [alice, bob]) {
      const { relay } = (await as(member).snapshot()).webHosting
      expect(relay).toMatchObject({ isOn: true, isConnected: false, servesPublicApps: true, servesCustomDomains: true })
    }
    expect((await as(carol).snapshot()).webHosting.relay).toBeNull()
  })
})

describe("the SSH server's addresses", () => {
  test("without ssh.public_host only the way through the relay is shown, and with it both", async () => {
    const { ctx } = await enrolled()
    const relay = { host: "demo.hortus.me", privateAuthority: false }
    expect(sshServerView(ctx)).toMatchObject({ direct: null, relay })
    ctx.config.ssh.public_host = "ssh.example.net:2222"
    expect(sshServerView(ctx)).toMatchObject({ direct: { host: "ssh.example.net", port: 2222 }, relay })
    ctx.config.relay.acme.ca_bundle = "/ca.pem"
    expect(sshServerView(ctx)!.relay).toEqual({ ...relay, privateAuthority: true })
  })

  test("nothing about the relay is shown while SSH through it, or the relay itself, is off", async () => {
    const { ctx } = await enrolled()
    ctx.config.relay.ssh_enabled = false
    expect(sshServerView(ctx)).toMatchObject({ direct: { port: 2222 }, relay: null })
    Object.assign(ctx.config.relay, { ssh_enabled: true, enabled: false })
    expect(sshServerView(ctx)).toMatchObject({ direct: { port: 2222 }, relay: null })
  })
})
