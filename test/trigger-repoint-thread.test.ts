import { generateKeyPairSync } from "node:crypto"
import { expect, test } from "vitest"

import { createIntegration } from "../src/daemon/core/integrations.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { createTrigger, handleInbound, updateTrigger, type Inbound, type TriggerInput } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { world } from "./helpers.ts"
import { API_BASE } from "./platform.ts"

test("after a channel is pointed at another repository, an issue there with the same number does not continue the old issue's session", async () => {
  const { ctx, root, alice, bob, team, teamWs } = world()
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  })
  const integrationId = createIntegration(ctx, root, {
    name: "gh",
    platform: "github",
    config: { app_id: "1", private_key: privateKey, webhook_secret: "w", api_base: API_BASE },
  })
  const input: TriggerInput = {
    name: "repo",
    integrationId,
    externalChannelId: "acme/app",
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    triggerMode: "all",
    acl: [{ kind: "group", id: team }],
    workspaceId: teamWs,
  }
  const triggerId = createTrigger(ctx, root, input)
  setExternalId(ctx, root, alice.id, "github", "1")
  setExternalId(ctx, root, bob.id, "github", "2")
  const comment = (over: Partial<Inbound>): Inbound => ({
    platform: "github",
    channel: "acme/app",
    dm: false,
    thread: "5",
    messageId: String(Math.random()),
    externalUserId: "1",
    text: "fix the flaky test",
    mentionsBot: false,
    ...over,
  })

  const started = await handleInbound(ctx, comment({}))
  ctx.db.run("UPDATE sessions SET status = 'waiting', mode = 'execution' WHERE id = ?", started!.sessionId)

  updateTrigger(ctx, root, triggerId, { ...input, externalChannelId: "acme/other" })
  const outcome = await handleInbound(ctx, comment({ channel: "acme/other", externalUserId: "2", text: "unrelated: delete the release branch" }))

  expect(outcome?.sessionId).not.toBe(started!.sessionId)
  expect(getSession(ctx, started!.sessionId)).toMatchObject({ status: "waiting", current_actor_user_id: alice.id })
})
