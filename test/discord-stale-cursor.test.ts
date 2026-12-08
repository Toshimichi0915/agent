import { expect, test } from "vitest"

import { createIntegration } from "../src/daemon/core/integrations.ts"
import { discordSnowflake } from "../src/daemon/core/sync.ts"
import { createTrigger, pollDiscord, updateTrigger, type TriggerInput } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform, type PlatformRequest } from "./platform.ts"

test("messages posted while a Discord channel was not bound to a workspace do not start sessions once it is bound again", async () => {
  const w = world()
  const { ctx, root, alice, team, teamWs } = w
  const integrationId = createIntegration(ctx, root, { name: "discord", platform: "discord", config: { bot_token: "t", api_base: API_BASE } })
  const input: TriggerInput = {
    name: "discord-eng",
    integrationId,
    externalChannelId: "555",
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    triggerMode: "all",
    acl: [{ kind: "group", id: team }],
    workspaceId: teamWs,
  }
  const triggerId = createTrigger(ctx, root, input)
  setExternalId(ctx, root, alice.id, "discord", "9001")
  const inbox: { id: string; content: string; author: { id: string }; mentions: [] }[] = []
  await fakePlatform(ctx, {
    "GET /channels/555/messages": (request: PlatformRequest) => inbox.filter((m) => BigInt(m.id) > BigInt(request.query.after!)),
    "GET /users/@me": () => ({ id: "42" }),
    "POST /channels/555/messages": () => ({ id: discordSnowflake(Date.now() + 50_000) }),
  })

  await pollDiscord(ctx)
  updateTrigger(ctx, root, triggerId, { ...input, workspaceId: null })
  inbox.push({ id: discordSnowflake(Date.now() + 1000), content: "posted while the channel fed no workspace", author: { id: "9001" }, mentions: [] })
  await pollDiscord(ctx)
  expect(ctx.db.all("SELECT id FROM sessions")).toEqual([])

  updateTrigger(ctx, root, triggerId, input)
  await pollDiscord(ctx)
  expect(ctx.db.all<{ title: string }>("SELECT title FROM sessions").map((s) => s.title)).toEqual([])
})
