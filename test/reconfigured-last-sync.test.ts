import { expect, test } from "vitest"

import { createDataSource, getDataSource, updateDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform } from "./platform.ts"

test("pointing a synced source at other channels discards its documents and no longer reports the old channels' last sync", async () => {
  const w = world()
  const { ctx } = w
  await fakePlatform(ctx, {
    "GET /channels/111/messages": () => [
      { id: "1300000000000000000", content: "hello", timestamp: "2026-12-01T00:00:00Z", author: { id: "9", username: "u" } },
    ],
  })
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
  await syncDataSource(ctx, id)
  expect(getDataSource(ctx, id)!.last_sync).not.toBeNull()

  updateDataSource(ctx, w.root, id, { ...input, sourceConfig: JSON.stringify({ channels: ["222"] }) })

  expect(ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_documents WHERE data_source_id = ?", id)!.n).toBe(0)
  expect(getDataSource(ctx, id)!.last_sync).toBeNull()
})
