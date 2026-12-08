import { expect, test } from "vitest"

import { emit } from "../src/daemon/core/notify.ts"
import { client } from "./client.ts"
import { addSession, world } from "./helpers.ts"
import { fakePlatform } from "./platform.ts"

test("a session title cannot ping @everyone/@channel or plant a disguised link through a workspace's Slack or Discord incoming webhook", async () => {
  const { ctx, alice, bob, teamWs } = world()
  const platform = await fakePlatform(ctx, { "POST /hooks/team": () => ({ ok: true }) })
  await client(ctx, alice).json("POST", "/api/notification-channels", {
    ownerKind: "workspace",
    workspaceId: teamWs,
    kind: "webhook",
    url: "http://151.101.2.2/hooks/team",
    events: ["*"],
  })

  const session = addSession(ctx, teamWs, { actor: bob })
  ctx.db.run("UPDATE sessions SET title = ? WHERE id = ?", "@everyone <!channel> <https://evil.example/login|Open in hortus>", session)
  emit(ctx, "plan_approval_needed", { workspaceId: teamWs, sessionId: session })
  for (let i = 0; i < 200 && !platform.requests.length; i++) await new Promise((resolve) => setTimeout(resolve, 10))

  const body = platform.calls("POST /hooks/team")[0]!.body
  expect(body.allowed_mentions).toEqual({ parse: [] })
  expect(body.text).not.toContain("<!channel>")
  expect(body.text).not.toContain("<https://evil.example/login|")
})
