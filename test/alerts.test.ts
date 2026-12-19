import { afterEach, expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { alertAdmins, clearAlerts } from "../src/daemon/core/alerts.ts"
import { emit } from "../src/daemon/core/notify.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { addUser, world } from "./helpers.ts"
import { fakePlatform } from "./platform.ts"

const HOUR = 3_600_000

afterEach(() => void vi.useRealTimers())

const alerts = (ctx: Ctx) => ctx.db.all<{ title: string }>("SELECT title FROM notifications WHERE event_type = 'relay_problem'").map(({ title }) => title)

test("a problem is reported to every active System Admin, in the inbox and through their own channels only", async () => {
  const { ctx, root, alice, bob, teamWs } = world()
  const second = addUser(ctx, "second", "system_admin")
  const gone = addUser(ctx, "gone", "system_admin")
  ctx.db.run("UPDATE users SET disabled = 1 WHERE id = ?", gone.id)
  const platform = await fakePlatform(ctx, { "POST /hooks/root": () => ({ ok: true }), "POST /hooks/other": () => ({ ok: true }) })
  const hook = { ownerKind: "user", kind: "webhook", url: "http://151.101.2.2/hooks/other", events: ["*"] }
  await client(ctx, root).json("POST", "/api/notification-channels", { ...hook, url: "http://151.101.2.2/hooks/root", events: ["relay_problem"] })
  await client(ctx, alice).json("POST", "/api/notification-channels", hook)
  await client(ctx, alice).json("POST", "/api/notification-channels", { ...hook, ownerKind: "workspace", workspaceId: teamWs })

  alertAdmins(ctx, "x", "The relay says: <!channel> closed for lunch. Wait.", "once")
  await vi.waitUntil(() => platform.requests.length > 0)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(platform.requests).toHaveLength(1)
  const { body } = platform.calls("POST /hooks/root")[0]!
  expect(body).toMatchObject({ event_type: "relay_problem", workspace_name: "hortus", title: "The relay says: <!channel> closed for lunch. Wait." })
  expect(body.text).toBe(
    "Problem with the relay · hortus: The relay says: &lt;!channel&gt; closed for lunch. Wait.\nhttp://localhost:7443/settings/admin/relay",
  )
  const inbox = async (user: Parameters<typeof client>[1]) => (await client(ctx, user).json<Snapshot>("GET", "/api/snapshot")).notifications
  for (const admin of [root, second]) {
    expect(await inbox(admin)).toMatchObject([{ workspaceId: null, eventType: "relay_problem", title: "The relay says: <!channel> closed for lunch. Wait." }])
  }
  for (const user of [alice, bob]) expect(await inbox(user)).toEqual([])
  expect(ctx.db.all("SELECT 1 FROM notifications WHERE user_id = ?", gone.id)).toEqual([])
})

test("a long text with a link arrives in Discord: cut to what a message may have, with the links whole", async () => {
  const { ctx, root } = world()
  const platform = await fakePlatform(ctx, { "POST /hooks/root": () => ({ ok: true }) })
  await client(ctx, root).json("POST", "/api/notification-channels", {
    ownerKind: "user",
    kind: "webhook",
    url: "http://151.101.2.2/hooks/root",
    events: ["relay_problem"],
  })
  const link = "https://portal.letsencrypt.org/sfe/v1/unpause?jwt=eyJ_a_b~c*d"
  alertAdmins(ctx, "x", `Too many failures. Visit ${link} [now](https://elsewhere.test/a_b). ${"_".repeat(1500)}`, "once")
  await vi.waitUntil(() => platform.requests.length > 0)
  const content = platform.calls("POST /hooks/root")[0]!.body.content as string
  expect(content).toContain("Visit https://portal.letsencrypt.org/sfe/v1/unpause?jwt=eyJ_a_b~c\\*d \\[now\\]\\(https://elsewhere.test/a_b\\). \\_\\_")
  expect(content).toHaveLength(2000)
  expect(content).toMatch(/…\nhttp:\/\/localhost:7443\/settings\/admin\/relay$/)
})

test("a lasting problem is reported once until it is cleared, and a daily one once a day", () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const { ctx } = world()
  const report = () => {
    alertAdmins(ctx, "connection:certificate", "lasting", "once")
    alertAdmins(ctx, "superseded", "daily", "day")
  }
  report()
  report()
  expect(alerts(ctx)).toEqual(["lasting", "daily"])
  vi.setSystemTime(Date.now() + 24 * HOUR - 1)
  report()
  expect(alerts(ctx)).toHaveLength(2)
  vi.setSystemTime(Date.now() + 1)
  report()
  expect(alerts(ctx)).toEqual(["lasting", "daily", "daily"])
  clearAlerts(ctx, "connection:")
  report()
  expect(alerts(ctx)).toEqual(["lasting", "daily", "daily", "lasting"])
})

test("a daily problem reported while the clock was far ahead is reported again once the clock is right", () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const { ctx } = world()
  const now = Date.now()
  vi.setSystemTime(now + 3650 * 24 * HOUR)
  alertAdmins(ctx, "superseded", "daily", "day")
  vi.setSystemTime(now)
  alertAdmins(ctx, "superseded", "daily", "day")
  alertAdmins(ctx, "superseded", "daily", "day")
  expect(alerts(ctx)).toEqual(["daily", "daily"])
})

test("a notice about refused apps names them in a message outside the Console too", async () => {
  const { ctx, alice, teamWs } = world()
  const platform = await fakePlatform(ctx, { "POST /hooks/team": () => ({ ok: true }) })
  const hook = { ownerKind: "workspace", workspaceId: teamWs, kind: "webhook", url: "http://151.101.2.2/hooks/team", events: ["*"] }
  await client(ctx, alice).json("POST", "/api/notification-channels", hook)
  emit(ctx, "web_site_relay_problem", { workspaceId: teamWs, title: "blog, shop" })
  await vi.waitUntil(() => platform.requests.length > 0)
  expect(platform.calls("POST /hooks/team")[0]!.body.text).toMatch(/^Web app refused by the relay · team-ws: blog, shop\n/)
})
