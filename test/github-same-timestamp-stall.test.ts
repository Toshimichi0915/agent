import { generateKeyPairSync } from "node:crypto"
import { expect, test } from "vitest"

import { createDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform, type PlatformRequest } from "./platform.ts"

test("a GitHub source eventually stores every issue even when more than ten pages share one updated_at", async () => {
  const w = world()
  const { ctx } = w
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  })
  const stamp = new Date(Date.now() - 86400_000).toISOString()
  const issues = Array.from({ length: 1050 }, (_, index) => ({
    number: index + 1,
    title: `Issue ${index + 1}`,
    body: "",
    state: "open",
    html_url: `https://github.example/acme/app/issues/${index + 1}`,
    created_at: stamp,
    updated_at: stamp,
    comments: 0,
    user: { login: "octo" },
    labels: [],
  }))
  await fakePlatform(ctx, {
    "GET /repos/acme/app/installation": () => ({ id: 77 }),
    "POST /app/installations/77/access_tokens": () => ({ token: "ghs", expires_at: new Date(Date.now() + 3600_000).toISOString() }),
    "GET /repos/acme/app/issues": (request: PlatformRequest) => {
      const page = Number(request.query.page ?? "1")
      return issues.filter((issue) => issue.updated_at >= (request.query.since ?? "")).slice((page - 1) * 100, page * 100)
    },
  })
  const integrationId = createIntegration(ctx, w.root, {
    name: "github",
    platform: "github",
    config: { app_id: "1", private_key: privateKey, api_base: API_BASE },
  })
  const { id } = createDataSource(ctx, w.root, {
    kind: "github",
    name: "gh",
    integrationId,
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    sourceConfig: '{"repo":"acme/app"}',
    acl: [],
  })

  for (let run = 0; run < 3; run++) await syncDataSource(ctx, id)

  expect(ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_documents WHERE data_source_id = ?", id)!.n).toBe(1050)
}, 30_000)
