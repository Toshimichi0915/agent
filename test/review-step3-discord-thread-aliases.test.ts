import { expect, test } from "vitest"

import { createIntegration } from "../src/daemon/core/integrations.ts"
import { discordSnowflake } from "../src/daemon/core/sync.ts"
import { createTrigger, pollDiscord } from "../src/daemon/core/triggers.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform } from "./platform.ts"

test("polling a busy Discord channel keeps the thread map bounded", async () => {
  const { ctx, root, team, teamWs } = world()
  const integrationId = createIntegration(ctx, root, { name: "discord", platform: "discord", config: { bot_token: "t", api_base: API_BASE } })
  createTrigger(ctx, root, {
    name: "d",
    integrationId,
    externalChannelId: "555",
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    triggerMode: "mention",
    acl: [{ kind: "group", id: team }],
    workspaceId: teamWs,
  })
  const start = Date.now() + 1000
  let next = 0
  await fakePlatform(ctx, {
    "GET /channels/555/messages": () =>
      Array.from({ length: 100 }, () => ({ id: discordSnowflake(start + next++), content: "chatter", author: { id: "777" }, mentions: [] })),
    "GET /users/@me": () => ({ id: "42" }),
  })

  await pollDiscord(ctx)
  for (let poll = 0; poll < 30; poll++) await pollDiscord(ctx)

  expect(ctx.runtime.threadAliases.size).toBeLessThanOrEqual(2000)
})
