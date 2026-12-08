import { expect, test } from "vitest"

import { createIntegration, type IntegrationRow } from "../src/daemon/core/integrations.ts"
import { discordSnowflake } from "../src/daemon/core/sync.ts"
import { createTrigger, pollDiscord } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform, reply } from "./platform.ts"

test("a bot that may read but not post in a Discord channel still handles every message of a poll", async () => {
  const { ctx, root, alice, bob, team, teamWs } = world()
  const id = createIntegration(ctx, root, { name: "discord", platform: "discord", config: { bot_token: "t", api_base: API_BASE } })
  const discord = ctx.db.get<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", id)!
  createTrigger(ctx, root, {
    name: "eng",
    integrationId: discord.id,
    externalChannelId: "555",
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    triggerMode: "all",
    acl: [{ kind: "group", id: team }],
    workspaceId: teamWs,
  })
  setExternalId(ctx, root, alice.id, "discord", "9001")
  setExternalId(ctx, root, bob.id, "discord", "9002")
  let inbox: object[] = []
  await fakePlatform(ctx, {
    "GET /channels/555/messages": (request) => inbox.filter((m) => BigInt((m as { id: string }).id) > BigInt(request.query.after!)),
    "GET /users/@me": () => ({ id: "42" }),
    "POST /channels/555/messages": () => reply(403, { message: "Missing Permissions" }),
  })

  await pollDiscord(ctx)
  inbox = [
    { id: discordSnowflake(Date.now() + 1000), content: "first incident question", author: { id: "9001" }, mentions: [] },
    { id: discordSnowflake(Date.now() + 2000), content: "an unrelated question", author: { id: "9002" }, mentions: [] },
    { id: discordSnowflake(Date.now() + 3000), content: "a third question", author: { id: "9001" }, mentions: [] },
  ]
  await pollDiscord(ctx)

  expect(ctx.db.all("SELECT title FROM sessions ORDER BY rowid").map((s) => (s as { title: string }).title)).toEqual([
    "first incident question",
    "an unrelated question",
    "a third question",
  ])
})
