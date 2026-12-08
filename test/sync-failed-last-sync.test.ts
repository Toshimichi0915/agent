import { expect, test } from "vitest"

import { createDof, getDof } from "../src/daemon/core/dofs.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDof } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform, reply } from "./platform.ts"

test("a sync in which every channel failed does not report a fresh last sync time", async () => {
  const w = world()
  const { ctx } = w
  await fakePlatform(ctx, { "GET /channels/222/messages": () => reply(403, { message: "Missing Access" }) })
  const integrationId = createIntegration(ctx, w.root, { name: "discord", platform: "discord", config: { bot_token: "t", api_base: API_BASE } })
  const { id } = createDof(ctx, w.root, {
    kind: "discord",
    name: "src",
    integrationId,
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    sourceConfig: JSON.stringify({ channels: ["222"] }),
    acl: [],
  })

  await expect(syncDof(ctx, id)).rejects.toThrow(/Missing Access/)

  expect(getDof(ctx, id)!.last_sync).toBeNull()
})
