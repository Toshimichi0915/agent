import { expect, test } from "vitest"

import { createIntegration, type IntegrationRow } from "../src/daemon/core/integrations.ts"
import { createTrigger, deliver } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakeLlm, fakePlatform } from "./platform.ts"

test("a TAINTED chat message that cannot start a session in a workspace needing attention is not sent to the paid detector", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  const id = createIntegration(ctx, root, { name: "slack", platform: "slack", config: { bot_token: "t", signing_secret: "s", api_base: API_BASE } })
  const slack = ctx.db.get<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", id)!
  createTrigger(ctx, root, {
    name: "eng",
    integrationId: slack.id,
    externalChannelId: "C1",
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    triggerMode: "all",
    acl: [{ kind: "group", id: team }],
    workspaceId: teamWs,
  })
  setExternalId(ctx, root, alice.id, "slack", "UALICE")
  await fakePlatform(ctx, { "POST /chat.postMessage": () => ({ ok: true }) })
  const llm = fakeLlm(ctx)
  ctx.db.run("UPDATE workspaces SET config_invalid = 1 WHERE id = ?", teamWs)

  for (let i = 0; i < 5; i++) {
    expect(
      await deliver(ctx, slack, {
        platform: "slack",
        channel: "C1",
        dm: false,
        thread: `1.${i}`,
        messageId: `1.${i}`,
        externalUserId: "UALICE",
        text: `please look ${i}`,
        mentionsBot: false,
      }),
    ).toBeNull()
  }

  expect(llm.length).toBe(0)
})
