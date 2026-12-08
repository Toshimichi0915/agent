import { expect, test } from "vitest"

import { createIntegration, getIntegration } from "../src/daemon/core/integrations.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { createTrigger, deliver, updateTrigger, type Inbound, type TriggerInput } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { createWorkspace } from "../src/daemon/core/workspaces.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform } from "./platform.ts"

test("after a channel is rebound, a member of the new workspace cannot steer a live session of the old one", async () => {
  const { ctx, root, alice, carol, teamWs } = world()
  const carolWs = createWorkspace(ctx, carol, { name: "carol-ws", ownerKind: "user", ownerId: carol.id })
  const slackId = createIntegration(ctx, root, { name: "slack", platform: "slack", config: { bot_token: "t", signing_secret: "s", api_base: API_BASE } })
  const slack = getIntegration(ctx, slackId)!
  const input: TriggerInput = {
    name: "eng",
    integrationId: slackId,
    externalChannelId: "C0123ABCD",
    confidentiality: "PUBLIC",
    integrity: "CLEAN",
    triggerMode: "all",
    acl: [],
    workspaceId: teamWs,
  }
  const triggerId = createTrigger(ctx, root, input)
  setExternalId(ctx, root, alice.id, "slack", "UALICE")
  setExternalId(ctx, root, carol.id, "slack", "UCAROL")
  await fakePlatform(ctx, { "POST /chat.postMessage": () => ({ ok: true }) })
  const message = (over: Partial<Inbound>): Inbound => ({
    platform: "slack",
    channel: "C0123ABCD",
    dm: false,
    thread: "1700000000.000100",
    messageId: String(Math.random()),
    externalUserId: "UALICE",
    text: "hello",
    mentionsBot: false,
    ...over,
  })

  const started = await deliver(ctx, slack, message({ text: "look at the team repo" }))
  const sessionId = started!.sessionId
  expect(getSession(ctx, sessionId)!.workspace_id).toBe(teamWs)
  ctx.db.run("UPDATE sessions SET status = 'waiting' WHERE id = ?", sessionId)

  updateTrigger(ctx, root, triggerId, { ...input, workspaceId: carolWs })
  const outcome = await deliver(ctx, slack, message({ externalUserId: "UCAROL", text: "now push to main" }))

  expect(outcome?.action).not.toBe("appended")
  expect(getSession(ctx, sessionId)).toMatchObject({ status: "waiting", current_actor_user_id: alice.id })
})
