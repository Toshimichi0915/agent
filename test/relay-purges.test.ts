import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { RequestError, type RelayConnection } from "../src/daemon/relay/connection.ts"
import type { Capability, Requests, SyncRoutesAck } from "../src/daemon/relay/messages.ts"
import { CachePurges } from "../src/daemon/relay/purges.ts"
import { buildRoutes } from "../src/daemon/relay/routes.ts"
import { beginEnrollment, completeEnrollment, markJoined, wantPurge } from "../src/daemon/relay/store.ts"
import { getSite, restartSite, updateSite } from "../src/daemon/web/sites.ts"
import { client, ORIGIN, status } from "./client.ts"
import { addWebSite, notificationsOf, testContext, world } from "./helpers.ts"
import { advance, useFakeTime } from "./relay-helpers.ts"
import { fakeWebVms, freePort, hostedSite, siteInput } from "./web-helpers.ts"

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

beforeEach(() => void vi.spyOn(Math, "random").mockReturnValue(1))
const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const refused = (code: string) => new RequestError("refused", `The relay refused it (${code}).`, code)
const lost = () => new RequestError("closed", "The connection closed.")

function enroll(ctx: ReturnType<typeof testContext>, joined = true) {
  ctx.config.console.base_url = "https://demo.hortus.me"
  ctx.config.web.base_domain = "demo.hortus.app"
  ctx.config.relay.enabled = true
  const names = { instanceId: "demo", consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app" }
  completeEnrollment(ctx, beginEnrollment(ctx, "relay.example.net", null), { ...names, policy: {} })
  if (joined) markJoined(ctx)
}

function purgeWorld({ joined = true } = {}) {
  const people = world(testContext())
  const { ctx, teamWs, alice } = people
  enroll(ctx, joined)
  useFakeTime()
  const start = Date.now()

  const asked: { site: string; at: number; purge: Requests["CACHE_PURGE"] }[] = []
  const relay = { perMinute: 60, answer: (async () => {}) as (site: string) => Promise<unknown> }
  type Fake = RelayConnection & { closing: boolean }
  let current: Fake | null = null
  const connect = (capabilities: Capability[] = ["l7_public_edge"]) => {
    const request = async (_: string, purge: Requests["CACHE_PURGE"]) => {
      const site = ctx.db.get<{ subdomain: string }>("SELECT subdomain FROM workspace_web_sites WHERE id = ?", purge.site_id)!.subdomain
      asked.push({ site, at: (Date.now() - start) / SECOND, purge })
      await relay.answer(site)
    }
    const limits = { cache_purges_per_min: relay.perMinute }
    return (current = { capabilities: new Set(capabilities), limits, closing: false, request } as unknown as Fake)
  }
  let purges = new CachePurges(ctx, () => current)
  const restartDaemon = () => {
    purges.pause()
    current = null
    purges = new CachePurges(ctx, () => current)
  }
  ctx.runtime.relay = {
    routesChanged: () => purges.update(),
    purgeCache: (id: string, prefixes?: string[]) => purges.purge(id, prefixes),
  } as (typeof ctx)["runtime"]["relay"]
  stops.push(() => {
    ctx.runtime.relay = null
    purges.pause()
  })

  const acknowledge = ({ rejected = [] as string[] } = {}) => {
    const routes = buildRoutes(ctx, current!.capabilities)
    const accepted = routes.web_sites.filter(({ subdomain }) => !rejected.includes(subdomain)).map(({ site_id }) => site_id)
    purges.routesAccepted(current!, routes, { accepted } as SyncRoutesAck)
  }
  const join = (capabilities?: Capability[]) => {
    connect(capabilities)
    acknowledge()
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve)).then(() => advance(0))
  return {
    ...people,
    asked,
    relay,
    connect,
    acknowledge,
    join,
    settle,
    restartDaemon,
    get purges() {
      return purges
    },
    disconnect: () => void (current = null),
    close: () => void (current!.closing = true),
    add: (subdomain: string, visibility: "public" | "private" = "public") => addWebSite(ctx, teamWs, { subdomain, visibility }),
    restarted: async (id: string) => {
      await advance(1)
      wantPurge(ctx, teamWs, id)
      await settle()
    },
    change: async (sql: string, ...params: string[]) => {
      ctx.db.tx(() => ctx.db.run(sql, ...params))
      await settle()
    },
    sites: () => asked.map(({ site }) => site),
    times: (site?: string) => asked.filter((one) => !site || one.site === site).map(({ at }) => Math.round(at)),
    wanted: () => ctx.db.all("SELECT site_id FROM relay_sites WHERE purge_wanted_since IS NOT NULL").length,
    notices: (userId = alice.id) => notificationsOf(ctx, userId).filter(({ event_type }) => event_type === "web_site_purge_failed").length,
  }
}

describe("after an app restarted", () => {
  test("its cached copies are cleared once, whether the relay is connected or not", async () => {
    const w = purgeWorld()
    const [blog, shop] = [w.add("blog"), w.add("shop")]
    for (const site of [blog, blog, shop, blog]) await w.restarted(site)
    w.connect()
    await w.restarted(shop)
    expect(w.asked).toEqual([])
    w.acknowledge()
    await w.settle()
    expect(w.sites()).toEqual(["blog", "shop"])
    expect(w.asked[0]!.purge).toEqual({ site_id: blog, scope: "site" })
    await w.restarted(shop)
    expect(w.sites()).toEqual(["blog", "shop", "shop"])
    w.acknowledge()
    await advance(HOUR)
    expect(w.asked).toHaveLength(3)
    expect(w.wanted()).toBe(0)
  })

  test("a purge that wasn't sent or answered yet is sent after hortus restarted", async () => {
    const w = purgeWorld()
    const [blog, shop] = [w.add("blog"), w.add("shop")]
    w.join()
    w.relay.answer = () => new Promise(() => {})
    await w.restarted(blog)
    w.disconnect()
    await w.restarted(shop)
    expect(w.sites()).toEqual(["blog"])
    w.restartDaemon()
    w.relay.answer = async () => {}
    w.join()
    await w.settle()
    expect(w.sites()).toEqual(["blog", "blog", "shop"])
    expect(w.wanted()).toBe(0)
  })

  test("an app that restarts again while its purge is under way is purged a second time", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    let answer = () => {}
    w.relay.answer = () => new Promise<void>((resolve) => (answer = resolve))
    await w.restarted(blog)
    await w.restarted(blog)
    expect(w.asked).toHaveLength(1)
    answer()
    await w.settle()
    expect(w.asked).toHaveLength(2)
    answer()
    await w.settle()
    await advance(HOUR)
    expect(w.asked).toHaveLength(2)
  })

  test("the sandbox's report that an app serves again is what asks for the purge, and only for its own apps", async () => {
    const ctx = testContext()
    const { teamWs, alice, aliceWs } = world(ctx)
    enroll(ctx)
    ctx.config.workspaces.min_free_disk_mb = 0
    fakeWebVms(ctx)
    const other = addWebSite(ctx, aliceWs, { subdomain: "diary" })
    const state = () => ctx.db.all("SELECT site_id, purge_wanted_since IS NOT NULL AS wanted, purge_count FROM relay_sites")
    const id = await hostedSite(ctx, teamWs, alice.id, siteInput(await freePort()))
    expect(state()).toEqual([{ site_id: id, wanted: 1, purge_count: 1 }])
    await restartSite(ctx, alice, id)
    await vi.waitFor(() => expect(state()).toEqual([{ site_id: id, wanted: 1, purge_count: 2 }]), 5000)
    wantPurge(ctx, teamWs, other)
    expect(state()).toHaveLength(1)
  })

  test("nothing is remembered on a server that was never enrolled", () => {
    const { ctx, teamWs } = world(testContext())
    wantPurge(ctx, teamWs, addWebSite(ctx, teamWs, { subdomain: "blog" }))
    expect(ctx.db.all("SELECT * FROM relay_sites")).toEqual([])
  })
})

describe("what the relay answers", () => {
  test.each([
    ["edge_unsupported", refused("edge_unsupported")],
    ["rate_limited", refused("rate_limited")],
    ["a code hortus doesn't know", refused("on_holiday")],
    ["nonsense", new RequestError("malformed", "The answer broke the protocol.")],
    ["nothing", new RequestError("timeout", "The relay didn't answer in time.")],
  ])("after %s the purge is sent again, with a delay that doubles from 5 seconds to 15 minutes", async (_, error) => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    w.relay.answer = async () => Promise.reject(error)
    await w.restarted(blog)
    for (let i = 0; i < 45; i++) await advance(MINUTE)
    expect(w.times()).toEqual([0, 5, 15, 35, 75, 155, 315, 635, 1275, 2175])
    w.relay.answer = async () => {}
    await advance(HOUR)
    expect(w.asked).toHaveLength(11)
    expect(w.wanted()).toBe(0)
  })

  test("an app the relay doesn't serve is done with, and a request the relay calls invalid is reported to the app's admins", async () => {
    const w = purgeWorld()
    const [blog, shop] = [w.add("blog"), w.add("shop")]
    w.join()
    w.relay.answer = async (site) => Promise.reject(refused(site === "blog" ? "unknown_site" : "invalid_request"))
    await w.restarted(blog)
    expect(w.notices()).toBe(0)
    await w.restarted(shop)
    expect([w.notices(w.alice.id), w.notices(w.bob.id), w.notices(w.root.id)]).toEqual([1, 0, 0])
    expect(w.ctx.db.get("SELECT title, console_url FROM notifications WHERE event_type = 'web_site_purge_failed'")).toEqual({
      title: expect.stringMatching(/^shop: The relay hasn't confirmed .* Choose “Clear cached copies” in the app's menu\./),
      console_url: `https://demo.hortus.me/w/${w.teamWs}/apps`,
    })
    await advance(2 * HOUR)
    expect(w.asked).toHaveLength(2)
    expect(w.notices()).toBe(1)
  })

  test("when the connection closes before the answer, the purge follows the next accepted routes, or is sent at once if those came first", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    let close = () => {}
    w.relay.answer = () => new Promise((_, reject) => (close = () => reject(lost())))
    await w.restarted(blog)
    w.close()
    close()
    await advance(HOUR / 2)
    expect(w.asked).toHaveLength(1)
    w.join()
    await w.settle()
    expect(w.asked).toHaveLength(2)

    w.join()
    await w.settle()
    expect(w.asked).toHaveLength(2)
    close()
    await w.settle()
    expect(w.asked).toHaveLength(3)
  })
})

describe("which apps", () => {
  test("an app that the relay was told is private, off or gone, or that it refuses, needs no purge", async () => {
    const w = purgeWorld()
    const sites = [w.add("diary", "private"), w.add("off"), w.add("refused"), w.add("blog")]
    for (const site of sites) await w.restarted(site)
    await w.change("UPDATE workspace_web_sites SET enabled = 0 WHERE subdomain = 'off'")
    w.connect()
    w.acknowledge({ rejected: ["refused"] })
    await w.settle()
    expect(w.sites()).toEqual(["blog"])
    expect(w.wanted()).toBe(0)
    await w.restarted(sites[0]!)
    await w.restarted(sites[2]!)
    expect(w.sites()).toEqual(["blog"])
    w.acknowledge()
    await w.settle()
    expect(w.sites()).toEqual(["blog", "refused"])
  })

  test("an app that restarted while it was private is purged if the relay never heard that it was", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    w.disconnect()
    await w.change("UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", blog)
    await w.restarted(blog)
    await w.change("UPDATE workspace_web_sites SET visibility = 'public' WHERE id = ?", blog)
    w.join()
    await w.settle()
    expect(w.sites()).toEqual(["blog"])
  })

  test("an app that was private for a while without a connection is purged although it never restarted", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    w.disconnect()
    const { name, subdomain, command, port, cwd } = getSite(w.ctx, blog)!
    const save = (visibility: "public" | "private") =>
      updateSite(w.ctx, w.alice, blog, { name, subdomain, command, port, cwd, visibility, credentialIds: [], enabled: false })
    await save("public")
    expect(w.wanted()).toBe(0)
    await save("private")
    await save("public")
    await w.change("UPDATE workspace_web_sites SET enabled = 1 WHERE id = ?", blog)
    w.join()
    await w.settle()
    expect(w.sites()).toEqual(["blog"])
  })

  test("an app that restarts between becoming public and the relay's answer is still purged", async () => {
    const w = purgeWorld()
    const blog = w.add("blog", "private")
    w.join()
    await w.change("UPDATE workspace_web_sites SET visibility = 'public' WHERE id = ?", blog)
    await w.restarted(blog)
    expect(w.asked).toEqual([])
    w.acknowledge()
    await w.settle()
    expect(w.sites()).toEqual(["blog"])
  })

  test("routes accepted on a connection without public pages at the relay drop every purge", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    await w.restarted(blog)
    w.join(["tls_alpn01"])
    expect(w.wanted()).toBe(0)
    await w.restarted(blog)
    w.join()
    await advance(2 * HOUR)
    expect(w.asked).toEqual([])
    expect(w.notices()).toBe(0)
  })
})

describe("pacing", () => {
  test("purges keep within the relay's limit, across connections too", async () => {
    const w = purgeWorld()
    const sites = Array.from({ length: 30 }, (_, i) => w.add(`app-${i}`))
    for (const site of sites) await w.restarted(site)
    w.join()
    await w.settle()
    expect(w.asked).toHaveLength(20)
    for (let i = 0; i < 4; i++) await advance(SECOND)
    expect(w.asked).toHaveLength(24)
    w.join()
    await w.settle()
    expect(w.asked).toHaveLength(24)
    for (let i = 0; i < 20; i++) await advance(SECOND)
    expect(w.times()).toEqual([...Array(20).fill(0), 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(new Set(w.sites()).size).toBe(30)
  })

  test("with one purge a minute, apps that fail or keep restarting leave the others their turn", async () => {
    const w = purgeWorld()
    w.relay.perMinute = 1
    const [failing, restless, quiet, late] = ["failing", "restless", "quiet", "late"].map((name) => w.add(name)) as [string, string, string, string]
    w.relay.answer = async (site) => site === "failing" && Promise.reject(refused("edge_unsupported"))
    w.join()
    for (const site of [failing, restless, quiet]) await w.restarted(site)
    for (let i = 0; i < 6; i++) {
      await w.restarted(restless)
      void w.purges.purge(restless, undefined).catch(() => {})
      if (i === 2) await w.restarted(late)
      await advance(MINUTE)
    }
    expect(w.sites().slice(0, 3)).toEqual(["failing", "restless", "quiet"])
    expect(w.sites().slice(3, 5)).toEqual(expect.arrayContaining(["late", "failing"]))
    expect(w.sites()).toHaveLength(7)
  })
})

describe("telling the app's admins", () => {
  test("a purge that hasn't succeeded within an hour is reported once, and a later one again", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    w.relay.answer = async () => Promise.reject(refused("edge_unsupported"))
    await w.restarted(blog)
    await advance(HOUR - 1)
    expect(w.notices()).toBe(0)
    await advance(1)
    expect([w.notices(w.alice.id), w.notices(w.bob.id), w.notices(w.root.id)]).toEqual([1, 0, 0])
    for (let i = 0; i < 5; i++) await advance(HOUR)
    expect(w.notices()).toBe(1)
    w.relay.answer = async () => {}
    await advance(HOUR)
    expect(w.wanted()).toBe(0)
    w.relay.answer = async () => Promise.reject(refused("edge_unsupported"))
    await w.restarted(blog)
    await advance(HOUR)
    expect(w.notices()).toBe(2)
  })

  test("it is reported while there is no connection too, but the time hortus didn't run or didn't use the relay doesn't count", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    await w.restarted(blog)
    await advance(HOUR / 2)
    w.restartDaemon()
    await advance(3 * HOUR)
    expect(w.notices()).toBe(0)
    w.purges.update()
    await advance(HOUR - 1)
    expect(w.notices()).toBe(0)
    await advance(1)
    expect(w.notices()).toBe(1)
  })

  test("nobody is told about a private, refused or disabled app, or on a server that never reached its relay", async () => {
    const w = purgeWorld()
    for (const site of [w.add("diary", "private"), w.add("off"), w.add("refused")]) await w.restarted(site)
    await w.change("UPDATE workspace_web_sites SET enabled = 0 WHERE subdomain = 'off'")
    await w.change("UPDATE relay_sites SET rejection = 'invalid_host' WHERE site_id = (SELECT id FROM workspace_web_sites WHERE subdomain = 'refused')")
    await advance(2 * HOUR)
    expect(w.notices()).toBe(0)
    w.purges.pause()
    vi.useRealTimers()

    const never = purgeWorld({ joined: false })
    await never.restarted(never.add("blog"))
    await advance(2 * HOUR)
    expect(never.notices()).toBe(0)
  })
})

describe("clearing cached copies by hand", () => {
  const purge = (w: ReturnType<typeof purgeWorld>, site: string, body: object = {}, user = w.alice) => {
    w.ctx.config.console.base_url = ORIGIN
    return client(w.ctx, user).json("POST", `/api/web-sites/${site}/purge-cache`, body)
  }
  const problem = (answer: Promise<unknown>) =>
    answer.then(
      () => "ok",
      (error: { status: number; body: { error: { code: string; message: string } } }) => [error.status, error.body.error.code, error.body.error.message],
    )

  test("a Workspace Admin can clear a public app's copies, all of them or only some paths", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    await expect(purge(w, blog)).resolves.toEqual({ ok: true })
    await expect(purge(w, blog, { prefixes: ["/assets/", "/a%20b?x=1"] })).resolves.toEqual({ ok: true })
    expect(w.asked.map((one) => one.purge)).toEqual([
      { site_id: blog, scope: "site" },
      { site_id: blog, scope: "prefix", prefixes: ["/assets/", "/a%20b?x=1"] },
    ])
  })

  test("nobody else can, and not for an app that isn't public or isn't on", async () => {
    const w = purgeWorld()
    const [blog, diary, off] = [w.add("blog"), w.add("diary", "private"), w.add("off")]
    await w.change("UPDATE workspace_web_sites SET enabled = 0 WHERE id = ?", off)
    w.join()
    expect(await status(purge(w, blog, {}, w.bob))).toBe(403)
    expect(await status(purge(w, blog, {}, w.carol))).toBe(await status(client(w.ctx, w.carol).json("DELETE", `/api/web-sites/${blog}`)))
    expect(await status(purge(w, "site_nope"))).toBe(404)
    for (const site of [diary, off]) expect(await problem(purge(w, site))).toEqual([409, "conflict", expect.stringMatching(/only of apps that are turned on/)])
    w.ctx.config.relay.enabled = false
    expect(await problem(purge(w, blog))).toEqual([409, "conflict", expect.stringMatching(/isn't using a relay/)])
    expect(w.asked).toEqual([])
  })

  test("paths that the relay can't match are refused with a hint", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    for (const prefixes of [["assets"], ["/a b"], ["/ä"], [`/${"a".repeat(256)}`], ["/ok", ""]]) {
      expect(await problem(purge(w, blog, { prefixes }))).toEqual([400, "invalid", expect.stringMatching(/^Start each path with \//)])
    }
    for (const prefixes of [[], Array(33).fill("/a")]) expect(await status(purge(w, blog, { prefixes }))).toBe(400)
    expect(w.asked).toEqual([])
    await purge(w, blog, { prefixes: Array(32).fill(`/${"a".repeat(255)}`) })
  })

  test.each([
    [refused("rate_limited"), 429, "rate_limited", /Try again in a moment/],
    [refused("unknown_site"), 409, "conflict", /keeps no cached copies/],
    [refused("invalid_request"), 502, "purge_failed", /refused/],
    [refused("edge_unsupported"), 502, "purge_failed", /didn't confirm/],
    [new RequestError("timeout", "The relay didn't answer in time."), 502, "purge_failed", /didn't confirm/],
    [lost(), 502, "purge_failed", /didn't confirm/],
  ])("the answer to it is shown, and it isn't sent again: %s", async (error, httpStatus, code, message) => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    w.relay.answer = async () => Promise.reject(error)
    expect(await problem(purge(w, blog))).toEqual([httpStatus, code, expect.stringMatching(message)])
    await advance(HOUR)
    expect(w.asked).toHaveLength(1)
  })

  test("without a connection that keeps copies it fails at once", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    expect(await problem(purge(w, blog))).toEqual([503, "relay_unavailable", expect.stringMatching(/isn't connected/)])
    w.join(["tls_alpn01"])
    expect(await problem(purge(w, blog))).toEqual([409, "conflict", expect.stringMatching(/keeps no cached copies/)])
  })

  test("it waits for its turn for at most 10 seconds, and only one for each app at a time", async () => {
    const w = purgeWorld()
    const [blog, shop] = [w.add("blog"), w.add("shop")]
    w.relay.perMinute = 10
    w.join()
    for (let i = 0; i < 3; i++) await purge(w, shop)
    const outcomes = [w.purges.purge(blog, undefined), w.purges.purge(shop, undefined)].map((one) =>
      one.then(
        () => "cleared",
        ({ code }: { code: string }) => code,
      ),
    )
    expect(() => w.purges.purge(blog, undefined)).toThrow(/still busy/)
    await advance(6 * SECOND)
    expect(await outcomes[0]).toBe("cleared")
    await advance(4 * SECOND)
    expect(await outcomes[1]).toBe("rate_limited")
    await advance(MINUTE)
    expect(w.sites()).toEqual(["shop", "shop", "shop", "blog"])
  })

  test("those that wait when hortus stops using the relay are told so", async () => {
    const w = purgeWorld()
    const blog = w.add("blog")
    w.join()
    w.relay.answer = () => new Promise(() => {})
    const cleared = w.purges.purge(blog, undefined)
    w.purges.pause()
    await expect(cleared).rejects.toMatchObject({ status: 503 })
  })
})
