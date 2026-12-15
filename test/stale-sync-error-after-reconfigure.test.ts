import { expect, test } from "vitest"

import { createDataSource, getDataSource, updateDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform } from "./platform.ts"

test("a sync that was running while the source was reconfigured does not leave an error on the new configuration", async () => {
  const w = world()
  const { ctx } = w
  const integrationId = createIntegration(ctx, w.root, { name: "discord", platform: "discord", config: { bot_token: "t", api_base: API_BASE } })
  const input = {
    name: "src",
    integrationId,
    confidentiality: "PUBLIC" as const,
    integrity: "TAINTED" as const,
    sourceConfig: JSON.stringify({ channels: ["111"] }),
    acl: [],
  }
  const { id } = createDataSource(ctx, w.root, { kind: "discord", ...input })
  await fakePlatform(ctx, {
    "GET /channels/111/messages": () => {
      updateDataSource(ctx, w.root, id, { ...input, sourceConfig: JSON.stringify({ channels: ["222"] }) })
      return [{ id: "1300000000000000000", content: "hello", timestamp: "2026-12-01T00:00:00Z", author: { id: "9", username: "u" } }]
    },
  })

  await syncDataSource(ctx, id).catch(() => undefined)

  expect(JSON.parse(getDataSource(ctx, id)!.source_config)).toEqual({ channels: ["222"] })
  expect(ctx.runtime.syncErrors.get(id)).toBeUndefined()
})
