import { expect, test } from "vitest"

import { createDataSource, getDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform, reply } from "./platform.ts"

test("a sync in which every channel failed does not report a fresh last sync time", async () => {
  const w = world()
  const { ctx } = w
  await fakePlatform(ctx, { "GET /channels/222/messages": () => reply(403, { message: "Missing Access" }) })
  const integrationId = createIntegration(ctx, w.root, { name: "discord", platform: "discord", config: { bot_token: "t", api_base: API_BASE } })
  const { id } = createDataSource(ctx, w.root, {
    kind: "discord",
    name: "src",
    integrationId,
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    sourceConfig: JSON.stringify({ channels: ["222"] }),
    acl: [],
  })

  await expect(syncDataSource(ctx, id)).rejects.toThrow(/Missing Access/)

  expect(getDataSource(ctx, id)!.last_sync).toBeNull()
})
