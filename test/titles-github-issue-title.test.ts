import { createHmac, generateKeyPairSync } from "node:crypto"
import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { createTrigger } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform } from "./platform.ts"

function githubRequest(ctx: Ctx, event: string, payload: object) {
  const raw = JSON.stringify(payload)
  const signature = `sha256=${createHmac("sha256", "hook-secret").update(raw).digest("hex")}`
  return client(ctx).raw("/api/hooks/github", {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": signature },
    body: raw,
  })
}

test("a session started by a newly opened GitHub issue keeps the issue's own title instead of one the model writes", async () => {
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
  const titleRequests: string[] = []
  ctx.llm = async (call) => {
    if (call.cacheKey === "hortus:session-title") titleRequests.push(call.cacheKey)
    return {
      content: [{ type: "text", text: call.cacheKey === "hortus:session-title" ? "Investigate CI login failures" : "CLEAN" }],
      stopReason: "end_turn",
      tokensIn: 10,
      tokensOut: 1,
      usd: 0,
    }
  }
  await fakePlatform(ctx, {
    "GET /app": () => ({ slug: "hortus-bot" }),
    "GET /repos/acme/app/installation": () => ({ id: 77 }),
    "POST /app/installations/77/access_tokens": () => ({ token: "ghs_x", expires_at: new Date(Date.now() + 3600_000).toISOString() }),
    "POST /repos/acme/app/issues/5/comments": () => ({ id: 1 }),
  })
  const user = { id: 1001, type: "User" }
  const issue = {
    number: 5,
    title: "Login test is flaky on CI",
    body: "It fails about one run in ten with a timeout.\nSee the last three nightly runs.",
    user,
    created_at: new Date().toISOString(),
  }

  expect((await githubRequest(ctx, "issues", { action: "opened", repository: { full_name: "acme/app" }, issue })).status).toBe(200)
  for (let i = 0; i < 200 && !ctx.db.get("SELECT 1 FROM sessions"); i++) await new Promise((resolve) => setTimeout(resolve, 10))
  await new Promise((resolve) => setTimeout(resolve, 50))

  expect(ctx.db.all<{ title: string }>("SELECT title FROM sessions").map((s) => s.title)).toEqual(["Login test is flaky on CI"])
  expect(titleRequests).toEqual([])
})
