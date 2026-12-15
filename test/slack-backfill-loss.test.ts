import { expect, test } from "vitest"

import { createDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform, type PlatformRequest } from "./platform.ts"

test("a Slack channel with more history than one run can page through is completed by the next run", async () => {
  const { ctx, root, team } = world()
  const now = Date.now() / 1000
  const pages = 51
  await fakePlatform(ctx, {
    "GET /conversations.history": (request: PlatformRequest) => {
      const page = Number(request.query.cursor ?? "0")
      return {
        ok: true,
        messages: [{ ts: (now - 60 - page * 10).toFixed(6), username: "bot", text: `message ${page}` }],
        response_metadata: { next_cursor: page + 1 < pages ? String(page + 1) : "" },
      }
    },
  })
  const integrationId = createIntegration(ctx, root, { name: "slack", platform: "slack", config: { bot_token: "t", signing_secret: "s", api_base: API_BASE } })
  const { id } = createDataSource(ctx, root, {
    kind: "slack",
    name: "chat",
    integrationId,
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    sourceConfig: JSON.stringify({ channels: ["C0123ABCD"] }),
    acl: [{ kind: "group", id: team }],
  })

  await syncDataSource(ctx, id)
  await syncDataSource(ctx, id)

  expect(ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_documents WHERE data_source_id = ?", id)!.n).toBe(pages)
})
