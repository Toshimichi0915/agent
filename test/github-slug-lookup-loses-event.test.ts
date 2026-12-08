import { createHmac, generateKeyPairSync } from "node:crypto"
import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { createTrigger } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakeLlm, fakePlatform, reply } from "./platform.ts"

function githubRequest(ctx: Ctx, event: string, raw: string) {
  const signature = `sha256=${createHmac("sha256", "hook-secret").update(raw).digest("hex")}`
  return client(ctx).raw("/api/hooks/github", {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": signature },
    body: raw,
  })
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

test("a GitHub comment in an 'all' channel is not lost for good when the App name lookup fails once", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  })
  const github = createIntegration(ctx, root, {
    name: "gh",
    platform: "github",
    config: { app_id: "1", private_key: privateKey, webhook_secret: "hook-secret", api_base: API_BASE },
  })
  createTrigger(ctx, root, {
    name: "repo",
    integrationId: github,
    externalChannelId: "acme/app",
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    triggerMode: "all",
    acl: [{ kind: "group", id: team }],
    workspaceId: teamWs,
  })
  setExternalId(ctx, root, alice.id, "github", "1001")
  fakeLlm(ctx)
  let githubDown = true
  await fakePlatform(ctx, {
    "GET /app": () => (githubDown ? reply(502, { message: "bad gateway" }) : { slug: "hortus-bot" }),
    "GET /repos/acme/app/installation": () => ({ id: 77 }),
    "POST /app/installations/77/access_tokens": () => ({ token: "ghs_x", expires_at: new Date(Date.now() + 3600_000).toISOString() }),
    "POST /repos/acme/app/issues/3/comments": () => ({ id: 1 }),
  })
  const user = { id: 1001, type: "User" }
  const delivery = JSON.stringify({
    action: "created",
    repository: { full_name: "acme/app" },
    issue: { number: 3, body: "", user },
    comment: { id: 55, body: "please look at the flaky login test", user, created_at: new Date().toISOString() },
  })

  expect((await githubRequest(ctx, "issue_comment", delivery)).status).toBe(200)
  await settle()
  githubDown = false
  expect((await githubRequest(ctx, "issue_comment", delivery)).status).toBe(200)
  await settle()

  expect(ctx.db.all("SELECT id FROM sessions")).toHaveLength(1)
})
