import { describe, expect, test } from "vitest"

import { newDomain, reportOnDomain, saveDomain, siteChanged } from "../src/daemon/relay/domains.ts"
import type { Capability } from "../src/daemon/relay/messages.ts"
import { savePolicy } from "../src/daemon/relay/store.ts"
import { routeHost } from "../src/daemon/web/proxy.ts"
import { deleteSite, getSite, removeSiteDomain, setSiteDomain, setSiteEnabled } from "../src/daemon/web/sites.ts"
import type { CustomDomainStatus } from "../src/shared/model.ts"
import { addWebSite } from "./helpers.ts"
import { BLOG, edgeWorld, GET, head, refused, statusOf } from "./relay-edge-helpers.ts"
import { APPS, CONSOLE, until } from "./relay-helpers.ts"
import { VISITOR } from "./relay-visitors.ts"

const BRAND = "mybrand.net"
const WWW = `www.${BRAND}`
const SERVED: CustomDomainStatus[] = ["pending_dns", "provisioning_tls", "active"]

async function domainWorld() {
  const w = await edgeWorld()
  savePolicy(w.ctx, { custom_domains_allowed: true })
  const attach = (siteId: string, domain = BRAND, status: CustomDomainStatus = "active") =>
    saveDomain(w.ctx, newDomain({ site_id: siteId, domain, www_redirect: 1 }, status))
  attach(w.siteId)
  const get = (name: string, host = name) => w.exchange(head("GET /", [], host), { name })
  const change = (sql: string, ...params: string[]) =>
    w.ctx.db.tx(() => {
      const before = getSite(w.ctx, w.siteId)!
      w.ctx.db.run(sql, ...params)
      siteChanged(w.ctx, before)
    })
  return { ...w, attach, get, change }
}
type World = Awaited<ReturnType<typeof domainWorld>>

const CLOSED: [string, string, (w: World) => unknown][] = [
  ["the domain is removed", "ERR_SNI_MISMATCH", (w) => removeSiteDomain(w.ctx, w.alice, w.siteId)],
  ["another domain replaces it", "ERR_SNI_MISMATCH", (w) => setSiteDomain(w.ctx, w.alice, w.siteId, { domain: "other.net", wwwRedirect: false })],
  ["the app is turned off", "ERR_ROUTE_REMOVED", (w) => setSiteEnabled(w.ctx, w.alice, w.siteId, false)],
  ["the app becomes private", "ERR_ROUTE_REMOVED", (w) => w.change("UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", w.siteId)],
  ["the app is deleted", "ERR_SNI_MISMATCH", (w) => deleteSite(w.ctx, w.alice, w.siteId)],
  ["the relay pauses it", "ERR_ROUTE_REMOVED", (w) => stopped(w, "paused_quota")],
  ["the relay blocks it", "ERR_SITE_BLOCKED", (w) => stopped(w, "blocked")],
  ["another server took it", "ERR_ROUTE_REMOVED", (w) => stopped(w, "error")],
]
const stopped = (w: World, status: "paused_quota" | "blocked" | "error") =>
  reportOnDomain(w.ctx, w.siteId, BRAND, "reported", { status, www_status: "disabled", error: null, www_error: null })

describe("which app a custom domain reaches", () => {
  test("the app it is attached to, which hears the custom domain as its own name", async () => {
    const w = await domainWorld()
    for (const status of SERVED) {
      w.attach(w.siteId, BRAND, status)
      expect(statusOf(await w.get(BRAND)), status).toBe(200)
    }
    const heard = w.app.heard.toLowerCase().split("\r\n")
    expect(heard).toEqual(expect.arrayContaining([`host: ${BRAND}`, `x-forwarded-host: ${BRAND}`, `x-forwarded-for: ${VISITOR}`, "x-forwarded-proto: https"]))
    expect(w.app.heard).not.toContain(APPS)
    w.app.heard = ""
    expect(statusOf(await w.get(BLOG))).toBe(200)
    expect(w.app.heard.toLowerCase()).toContain(`host: ${BLOG}`)
    expect(w.app.heard).not.toContain(BRAND)
  })

  test("never another app, even after the domain moved there", async () => {
    const w = await domainWorld()
    const shop = addWebSite(w.ctx, w.teamWs, { subdomain: "shop", visibility: "public" })
    w.attach(shop, "shop.net")
    expect(await w.get("shop.net")).toEqual(refused("ERR_LOCAL_UNAVAILABLE"))
    removeSiteDomain(w.ctx, w.alice, w.siteId)
    w.attach(shop, BRAND)
    expect(await w.get(BRAND)).toEqual(refused("ERR_LOCAL_UNAVAILABLE"))
    expect(w.app.heard).toBe("")
  })

  test.each(CLOSED)("nothing at all from the moment that %s", async (_, code, happens) => {
    const w = await domainWorld()
    const early = w.open(BRAND)
    await w.peer.sync()
    await happens(w)
    early.end(head("GET /", [], BRAND))
    expect(await w.outcome(early)).toEqual(refused(code))
    expect(await w.get(BRAND)).toEqual(refused(code))
    expect(w.app.heard).toBe("")
  })

  test.each<[string, string, (w: World) => unknown]>([
    ["the plan no longer has custom domains", "ERR_ROUTE_REMOVED", (w) => savePolicy(w.ctx, { custom_domains_allowed: false })],
    ["the relay never said whether the plan has them", "ERR_ROUTE_REMOVED", (w) => w.ctx.db.run("UPDATE relay_enrollments SET policy = '{}'")],
    ["the connection didn't agree on them", "ERR_ROUTE_REMOVED", (w) => (w.connection.capabilities as Set<Capability>).delete("custom_domains")],
    ["its owner can't publish any more", "ERR_ROUTE_REMOVED", (w) => w.ctx.db.run("UPDATE users SET disabled = 1 WHERE id = ?", w.alice.id)],
    ["web hosting is off", "ERR_ROUTE_REMOVED", (w) => (w.ctx.config.web.base_domain = null)],
    ["it has become the Console's name", "ERR_SNI_MISMATCH", (w) => (w.ctx.config.console.base_url = `https://${BRAND}`)],
    ["the web base domain has come to cover it", "ERR_SNI_MISMATCH", (w) => (w.ctx.config.web.base_domain = "net")],
    [
      "its record says that it is on although the app is private",
      "ERR_ROUTE_REMOVED",
      (w) => w.ctx.db.run("UPDATE workspace_web_sites SET visibility = 'private'"),
    ],
    ["its record says that it is on although the app is off", "ERR_ROUTE_REMOVED", (w) => w.ctx.db.run("UPDATE workspace_web_sites SET enabled = 0")],
  ])("nothing while %s", async (_, code, happens) => {
    const w = await domainWorld()
    happens(w)
    expect(await w.get(BRAND)).toEqual(refused(code))
    expect(w.app.heard).toBe("")
  })

  test("the web base domain itself, only at the edge, while each name under it still leads to the app with that address", async () => {
    const w = await domainWorld()
    w.ctx.config.web.base_domain = BRAND
    expect(statusOf(await w.get(BRAND))).toBe(200)
    expect(w.app.heard.toLowerCase()).toContain(`host: ${BRAND}`)
    w.app.heard = ""
    expect(await w.get(WWW)).toEqual(refused("ERR_SNI_MISMATCH"))
    for (const purpose of ["WEB_HTTP", "CONSOLE_HTTP"] as const) expect(await w.visit({ purpose, name: BRAND }).outcome).not.toBe("secure")
    expect(routeHost(w.ctx, BRAND)).toEqual({ kind: "unknown" })
    expect(w.app.heard).toBe("")
    w.change("UPDATE workspace_web_sites SET subdomain = 'www' WHERE id = ?", w.siteId)
    for (const name of [BRAND, WWW]) expect(statusOf(await w.get(name)), name).toBe(200)
    expect(statusOf(await w.get(BRAND, WWW))).toBe(421)
  })

  test("not through its www address, a name under it or one that only looks like it", async () => {
    const w = await domainWorld()
    for (const name of [WWW, `shop.${BRAND}`, `${BRAND}.${APPS}`, `not-${BRAND}`, "brand.net", "net"]) {
      expect(await w.get(name), name).toEqual(refused("ERR_SNI_MISMATCH"))
      expect(await w.get(name, BRAND), name).toEqual(refused("ERR_SNI_MISMATCH"))
    }
    expect(w.app.heard).toBe("")
  })

  test("not a request whose Host is another of the app's names, another app's or the Console's", async () => {
    const w = await domainWorld()
    const shop = addWebSite(w.ctx, w.teamWs, { subdomain: "shop", visibility: "public" })
    w.attach(shop, "shop.net")
    for (const host of [BLOG, WWW, "shop.net", CONSOLE, `${BRAND}.evil.example`]) expect(statusOf(await w.get(BRAND, host)), host).toBe(421)
    expect(statusOf(await w.get(BLOG, BRAND))).toBe(421)
    expect(w.app.heard).toBe("")
    for (const host of [BRAND.toUpperCase(), `${BRAND}.`, `${BRAND}:443`]) expect(statusOf(await w.get(BRAND, host)), host).toBe(200)
    expect(w.app.heard.match(/^host: .*$/gim)!.map((line) => line.toLowerCase())).toEqual(Array(3).fill(`host: ${BRAND}`))
  })

  test("not the sign-in paths", async () => {
    const w = await domainWorld()
    for (const path of ["/__hortus_auth/callback?ticket=x&return_to=/", "/a/..%2f__HORTUS_auth/logout"]) {
      expect(statusOf(await w.exchange(head(`GET ${path}`, [], BRAND), { name: BRAND })), path).toBe(404)
    }
    expect(w.app.heard).toBe("")
  })

  test.each(["WEB_HTTP", "CONSOLE_HTTP", "SSH_TLS"] as const)("not over a connection that hortus decrypts itself (%s)", async (purpose) => {
    const w = await domainWorld()
    for (const name of [BRAND, WWW]) {
      const tls = purpose === "SSH_TLS" ? { ALPNProtocols: ["hortus-ssh/1"] } : {}
      expect(await w.visit({ purpose, name, tls }).outcome, name).not.toBe("secure")
    }
    expect(w.app.heard).toBe("")
  })
})

describe("visitors who are already there", () => {
  const UPGRADE = head("GET /socket", ["Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="], BRAND).replace(
    "Connection: close",
    "Connection: Upgrade\r\nUpgrade: websocket",
  )
  const SWITCHING =
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n"
  const DOWNLOAD = "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nhello"

  async function busy() {
    const w = await domainWorld()
    w.app.onData = (socket, text) => void socket.write(text.startsWith("GET /socket") ? SWITCHING : DOWNLOAD)
    const [download, socket, elsewhere] = [w.open(BRAND), w.open(BRAND), w.open(BLOG)]
    download.write(head("GET /", [], BRAND))
    socket.write(UPGRADE)
    elsewhere.write(GET)
    await until(() => [download, elsewhere].every((stream) => stream.text().endsWith("hello")) && socket.text().includes("101 Switching"))
    return { ...w, download, socket, elsewhere }
  }

  test.each(CLOSED)("a download and a WebSocket through the custom domain end as soon as %s", async (_, code, happens) => {
    const w = await busy()
    await happens(w)
    for (const stream of [w.download, w.socket]) expect(await w.outcome(stream)).toMatchObject({ ended: false, resetWith: code })
  })

  test.each(CLOSED.filter(([what]) => !what.startsWith("the app")))("those at the app's own address stay when %s", async (_, _code, happens) => {
    const w = await busy()
    await happens(w)
    await w.outcome(w.download)
    expect(w.elsewhere.isOpen).toBe(true)
    expect(w.ctx.runtime.webStreams.size).toBe(1)
  })

  test("a report that keeps the domain on disturbs nobody", async () => {
    const w = await busy()
    const report = { status: "provisioning_tls", www_status: "pending_dns", error: "acme_failed", www_error: null } as const
    reportOnDomain(w.ctx, w.siteId, BRAND, "reported", report)
    setSiteDomain(w.ctx, w.alice, w.siteId, { domain: BRAND, wwwRedirect: false })
    await w.peer.sync()
    await w.peer.sync()
    expect([w.download, w.socket, w.elsewhere].map(({ isOpen }) => isOpen)).toEqual([true, true, true])
  })
})
