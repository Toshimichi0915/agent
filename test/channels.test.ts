import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { emit } from "../src/daemon/core/notify.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { addSession, world } from "./helpers.ts"
import { API_BASE, fakePlatform, reply } from "./platform.ts"

const HOOK = "http://151.101.2.2/hooks/T000/secret-token"

async function settled(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
  await new Promise((resolve) => setTimeout(resolve, 20))
}

const channelsOf = async (ctx: Ctx, user: Parameters<typeof client>[1]) => (await client(ctx, user).json<Snapshot>("GET", "/api/snapshot")).notificationChannels

test("people manage their own channels, Workspace Admins manage the workspace's webhook, and webhook URLs stay on the server", async () => {
  const { ctx, root, alice, bob, teamWs } = world()
  const mine = client(ctx, alice)
  const webhook = { ownerKind: "user", kind: "webhook", label: "My pager", url: HOOK, events: ["*"] }

  expect(await status(mine.json("POST", "/api/notification-channels", { ...webhook, url: "ftp://example.com/x" }))).toBe(400)
  expect(await status(mine.json("POST", "/api/notification-channels", { ...webhook, events: [] }))).toBe(400)
  expect(await status(mine.json("POST", "/api/notification-channels", { ...webhook, events: ["made_up_event"] }))).toBe(400)
  expect(await status(mine.json("POST", "/api/notification-channels", { ...webhook, events: ["*", "turn_completed"] }))).toBe(400)
  expect(await status(mine.json("POST", "/api/notification-channels", { ...webhook, kind: "slack_dm" }))).toBe(409)
  expect(await status(mine.json("POST", "/api/notification-channels", { ownerKind: "workspace", workspaceId: teamWs, kind: "slack_dm", events: ["*"] }))).toBe(
    400,
  )
  expect(await status(client(ctx, bob).json("POST", "/api/notification-channels", { ...webhook, ownerKind: "workspace", workspaceId: teamWs }))).toBe(403)

  const personal = await mine.json("POST", "/api/notification-channels", webhook)
  const shared = await mine.json("POST", "/api/notification-channels", {
    ...webhook,
    ownerKind: "workspace",
    workspaceId: teamWs,
    label: "Team alerts",
    events: ["session_failed", "quota_exceeded"],
  })
  createIntegration(ctx, root, { name: "Slack", platform: "slack", config: { bot_token: "t", signing_secret: "s" } })
  await mine.json("POST", "/api/notification-channels", { ownerKind: "user", kind: "slack_dm", events: ["plan_approval_needed"] })
  expect(await status(mine.json("POST", "/api/notification-channels", { ownerKind: "user", kind: "slack_dm", events: ["*"] }))).toBe(409)

  const seen = await channelsOf(ctx, alice)
  expect(seen.map((c) => [c.ownerKind, c.kind, c.label, c.urlHost, c.events]).sort()).toEqual(
    [
      ["user", "webhook", "My pager", "151.101.2.2", ["*"]],
      ["workspace", "webhook", "Team alerts", "151.101.2.2", ["session_failed", "quota_exceeded"]],
      ["user", "slack_dm", "Slack DM", null, ["plan_approval_needed"]],
    ].sort(),
  )
  expect(JSON.stringify(await client(ctx, alice).json("GET", "/api/snapshot"))).not.toContain("secret-token")
  expect(await channelsOf(ctx, bob)).toEqual([])
  expect(await channelsOf(ctx, root)).toEqual([])

  expect(await status(client(ctx, bob).json("PUT", `/api/notification-channels/${shared.id}`, { label: "x", events: ["*"] }))).toBe(404)
  expect(await status(client(ctx, bob).json("DELETE", `/api/notification-channels/${personal.id}`))).toBe(404)
  await mine.json("PUT", `/api/notification-channels/${personal.id}`, { label: "Renamed", url: null, events: ["turn_completed"], enabled: false })
  expect((await channelsOf(ctx, alice)).find((c) => c.id === personal.id)).toMatchObject({
    label: "Renamed",
    urlHost: "151.101.2.2",
    events: ["turn_completed"],
    enabled: false,
  })
  await mine.json("DELETE", `/api/notification-channels/${shared.id}`)
  expect((await channelsOf(ctx, alice)).map((c) => c.id)).not.toContain(shared.id)
})

test("an event reaches the workspace webhook and each recipient's own matching channels with a fixed template", async () => {
  const { ctx, root, alice, bob, teamWs } = world()
  const platform = await fakePlatform(ctx, {
    "POST /hooks/team": () => ({ ok: true }),
    "POST /hooks/alice": () => ({ ok: true }),
    "POST /hooks/bob": () => ({ ok: true }),
    "POST /hooks/muted": () => ({ ok: true }),
    "POST /hooks/filtered": () => ({ ok: true }),
    "POST /conversations.open": () => ({ ok: true, channel: { id: "D0ALICE" } }),
    "POST /chat.postMessage": () => ({ ok: true }),
  })
  createIntegration(ctx, root, { name: "Slack", platform: "slack", config: { bot_token: "xoxb-token", signing_secret: "s", api_base: API_BASE } })
  setExternalId(ctx, root, alice.id, "slack", "UALICE")
  const hook = (path: string) => `http://151.101.2.2/hooks/${path}`
  const create = (user: typeof alice, body: object) =>
    client(ctx, user).json("POST", "/api/notification-channels", { ownerKind: "user", kind: "webhook", events: ["*"], ...body })
  await create(alice, { ownerKind: "workspace", workspaceId: teamWs, url: hook("team") })
  await create(alice, { url: hook("alice") })
  await create(alice, { url: hook("muted"), enabled: false })
  await create(alice, { url: hook("filtered"), events: ["session_failed"] })
  await create(alice, { kind: "slack_dm", events: ["plan_approval_needed"] })
  await create(bob, { url: hook("bob") })

  const session = addSession(ctx, teamWs, { actor: alice })
  emit(ctx, "plan_approval_needed", { workspaceId: teamWs, sessionId: session })
  await settled(() => platform.requests.length >= 4)

  const url = `http://localhost:7443/w/${teamWs}/s/${session}`
  const text = `Plan approval needed · team-ws: test session\n${url}`
  expect(platform.requests.map((r) => r.path).sort()).toEqual(["/chat.postMessage", "/conversations.open", "/hooks/alice", "/hooks/team"])
  expect(platform.calls("POST /hooks/team")[0]!.body).toEqual({
    event_type: "plan_approval_needed",
    workspace_name: "team-ws",
    session_title: "test session",
    console_url: url,
    text,
    content: text,
    allowed_mentions: { parse: [] },
  })
  expect(platform.calls("POST /conversations.open")[0]).toMatchObject({ authorization: "Bearer xoxb-token", body: { users: "UALICE" } })
  expect(platform.calls("POST /chat.postMessage")[0]!.body).toMatchObject({ channel: "D0ALICE", text })
})

test("a webhook that redirects or fails is reported by the test button and never followed", async () => {
  const { ctx, alice } = world()
  const platform = await fakePlatform(ctx, {
    "POST /hooks/ok": () => ({ ok: true }),
    "POST /hooks/moved": () => reply(302, {}, { location: "http://151.101.3.3/elsewhere" }),
    "POST /hooks/broken": () => reply(500, {}),
  })
  const api = client(ctx, alice)
  const create = async (path: string) =>
    (await api.json("POST", "/api/notification-channels", { ownerKind: "user", kind: "webhook", url: `http://151.101.2.2/hooks/${path}`, events: ["*"] }))
      .id as string

  await api.json("POST", `/api/notification-channels/${await create("ok")}/test`)
  expect(platform.calls("POST /hooks/ok")[0]!.body).toMatchObject({ event_type: "test", workspace_name: "hortus", session_title: null })
  expect((await api("POST", `/api/notification-channels/${await create("moved")}/test`)).status).toBe(502)
  expect(platform.requests.map((r) => r.path)).not.toContain("/elsewhere")
  const broken = await api("POST", `/api/notification-channels/${await create("broken")}/test`)
  expect(broken.status).toBe(502)
  expect(((await broken.json()) as { error: { message: string } }).error.message).toBe("The webhook answered 500.")
  const internal = await api(
    "POST",
    `/api/notification-channels/${await api.json("POST", "/api/notification-channels", { ownerKind: "user", kind: "webhook", url: "http://169.254.169.254/latest", events: ["*"] }).then((r) => r.id as string)}/test`,
  )
  expect(internal.status).toBe(502)
})

test("a Slack DM channel without a linked account explains what is missing", async () => {
  const { ctx, root, alice } = world()
  createIntegration(ctx, root, { name: "Slack", platform: "slack", config: { bot_token: "t", signing_secret: "s" } })
  const api = client(ctx, alice)
  const { id } = await api.json("POST", "/api/notification-channels", { ownerKind: "user", kind: "slack_dm", events: ["*"] })
  const res = await api("POST", `/api/notification-channels/${id}/test`)
  expect(res.status).toBe(409)
  expect(((await res.json()) as { error: { message: string } }).error.message).toContain("No Slack account is linked")
})
