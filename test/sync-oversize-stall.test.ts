import { generateKeyPairSync } from "node:crypto"
import { expect, test } from "vitest"

import { createDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform } from "./platform.ts"

test("one GitHub issue whose comments add up to more than 4 MB does not stop the source from syncing", async () => {
  const { ctx, root } = world()
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  })
  const issue = (number: number, comments: number) => ({
    number,
    title: `Issue ${number}`,
    body: "body",
    state: "open",
    html_url: `https://github.example/acme/app/issues/${number}`,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: `2026-11-0${number}T00:00:00Z`,
    comments,
    user: { login: "octo" },
    labels: [],
  })
  await fakePlatform(ctx, {
    "GET /repos/acme/app/installation": () => ({ id: 77 }),
    "POST /app/installations/77/access_tokens": () => ({ token: "ghs", expires_at: new Date(Date.now() + 3600_000).toISOString() }),
    "GET /repos/acme/app/issues": () => [issue(1, 100), issue(2, 0)],
    "GET /repos/acme/app/issues/1/comments": () =>
      Array.from({ length: 100 }, () => ({ body: "x".repeat(45_000), created_at: "2026-11-01T00:00:00Z", user: { login: "spammer" } })),
  })
  const integrationId = createIntegration(ctx, root, {
    name: "github",
    platform: "github",
    config: { app_id: "1", private_key: privateKey, api_base: API_BASE },
  })
  const { id } = createDataSource(ctx, root, {
    kind: "github",
    name: "gh",
    integrationId,
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    sourceConfig: JSON.stringify({ repo: "acme/app" }),
    acl: [],
  })

  for (let run = 0; run < 2; run++) await syncDataSource(ctx, id).catch(() => undefined)

  expect(ctx.db.all("SELECT doc_id FROM data_source_documents WHERE data_source_id = ? AND doc_id = 'issues/2'", id)).toHaveLength(1)
})
