import { expect, test } from "vitest"

import { createDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform } from "./platform.ts"

test("a failing Slack user lookup is not repeated for every message of the same author", async () => {
  const w = world()
  const { ctx } = w
  const messages = Array.from({ length: 30 }, (_, i) => ({ ts: (Date.now() / 1000 - 100 - i).toFixed(6), user: "U1", text: `message ${i}` }))
  const slack = await fakePlatform(ctx, {
    "GET /conversations.history": () => ({ ok: true, messages }),
    "GET /users.info": () => ({ ok: false, error: "missing_scope" }),
  })
  const integrationId = createIntegration(ctx, w.root, {
    name: "slack",
    platform: "slack",
    config: { bot_token: "xoxb", signing_secret: "s", api_base: API_BASE },
  })
  const { id } = createDataSource(ctx, w.root, {
    kind: "slack",
    name: "slack-source",
    integrationId,
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    sourceConfig: JSON.stringify({ channels: ["C0123ABCD"] }),
    acl: [],
  })

  await syncDataSource(ctx, id)
  expect(ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_documents WHERE data_source_id = ?", id)!.n).toBe(30)
  expect(slack.calls("GET /users.info").length).toBeLessThanOrEqual(1)
})
