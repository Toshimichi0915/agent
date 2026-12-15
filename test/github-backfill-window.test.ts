import { generateKeyPairSync } from "node:crypto"
import { expect, test } from "vitest"

import { createDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform } from "./platform.ts"

test("the first GitHub sync goes back integrations.backfill_days like Slack and Discord", async () => {
  const { ctx, root } = world()
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  })
  const github = await fakePlatform(ctx, {
    "GET /repos/acme/app/installation": () => ({ id: 1 }),
    "POST /app/installations/1/access_tokens": () => ({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() }),
    "GET /repos/acme/app/issues": () => [],
  })
  const integrationId = createIntegration(ctx, root, { name: "gh", platform: "github", config: { app_id: "1", private_key: privateKey, api_base: API_BASE } })
  const { id } = createDataSource(ctx, root, {
    kind: "github",
    name: "gh",
    integrationId,
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    sourceConfig: JSON.stringify({ repo: "acme/app" }),
    acl: [],
  })

  await syncDataSource(ctx, id)

  const since = github.calls("GET /repos/acme/app/issues")[0]!.query.since
  expect(since).toBeDefined()
  expect(Math.abs(Date.parse(since!) - (Date.now() - ctx.config.integrations.backfill_days * 86400_000))).toBeLessThan(60_000)
})
