import { expect, test } from "vitest"

import { createDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { discordSnowflake, syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform, reply, type PlatformRequest } from "./platform.ts"

test("a channel the bot can't read does not throw away the progress made on the source's healthy channels", async () => {
  const w = world()
  const { ctx } = w
  const ids = Array.from({ length: 3 }, (_, i) => discordSnowflake(Date.now() - 60_000 + i * 1000))
  const message = (id: string) => ({
    id,
    content: `message ${id}`,
    timestamp: new Date().toISOString(),
    author: { id: "9", username: "mika" },
    attachments: [],
  })
  const platform = await fakePlatform(ctx, {
    "GET /channels/111/messages": (request: PlatformRequest) => ids.filter((id) => BigInt(id) > BigInt(request.query.after!)).map(message),
    "GET /channels/222/messages": () => reply(403, { message: "Missing Access" }),
  })
  const integrationId = createIntegration(ctx, w.root, { name: "discord", platform: "discord", config: { bot_token: "t", api_base: API_BASE } })
  const { id } = createDataSource(ctx, w.root, {
    kind: "discord",
    name: "discord-source",
    integrationId,
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    sourceConfig: JSON.stringify({ channels: ["111", "222"] }),
    acl: [],
  })

  await expect(syncDataSource(ctx, id)).rejects.toThrow(/Missing Access/)
  await expect(syncDataSource(ctx, id)).rejects.toThrow(/Missing Access/)

  const healthy = platform.calls("GET /channels/111/messages")
  // The second run should continue channel 111 after the last message it already stored,
  // instead of re-reading the whole backfill window (and, past 10 pages, never reaching newer messages).
  expect(healthy.at(-1)!.query.after).toBe(ids.at(-1))
})
