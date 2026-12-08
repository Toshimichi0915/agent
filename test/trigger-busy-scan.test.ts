import { expect, test } from "vitest"

import { createIntegration, type IntegrationRow } from "../src/daemon/core/integrations.ts"
import { createTrigger, deliver } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakeLlm, fakePlatform } from "./platform.ts"

test("a TAINTED chat reply that cannot reach a busy session is not sent to the paid detector", async () => {
  const { ctx, root, alice, bob, team, teamWs } = world()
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
  setExternalId(ctx, root, bob.id, "slack", "UBOB")
  await fakePlatform(ctx, { "POST /chat.postMessage": () => ({ ok: true }) })
  const llm = fakeLlm(ctx)
  const message = (user: string, ts: string, text: string) => ({
    platform: "slack" as const,
    channel: "C1",
    dm: false,
    thread: "1.1",
    messageId: ts,
    externalUserId: user,
    text,
    mentionsBot: false,
  })

  const started = await deliver(ctx, slack, message("UALICE", "1.1", "look at the deploy"))
  ctx.db.run("UPDATE sessions SET status = 'running' WHERE id = ?", started!.sessionId)
  const before = llm.length
  for (let i = 0; i < 5; i++) expect(await deliver(ctx, slack, message("UBOB", `1.${i + 2}`, `still there? ${i}`))).toMatchObject({ action: "busy" })

  expect(llm.length - before).toBe(0)
})
