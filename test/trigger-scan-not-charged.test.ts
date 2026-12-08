import { expect, test } from "vitest"

import { createIntegration } from "../src/daemon/core/integrations.ts"
import { createTrigger, handleInbound, type Inbound } from "../src/daemon/core/triggers.ts"
import { utcDay } from "../src/daemon/core/usage.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import type { SessionRow } from "../src/daemon/db/rows.ts"
import type { LlmReply } from "../src/daemon/llm/index.ts"
import { world } from "./helpers.ts"

test("the prompt-injection scan of a chat message added to a waiting session is charged to that session", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  const integrationId = createIntegration(ctx, root, { name: "slack", platform: "slack", config: { bot_token: "t", signing_secret: "s" } })
  createTrigger(ctx, root, {
    name: "ext",
    integrationId,
    externalChannelId: "C0123ABCD",
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    triggerMode: "all",
    acl: [{ kind: "group", id: team }],
    workspaceId: teamWs,
  })
  setExternalId(ctx, root, alice.id, "slack", "UALICE")
  ctx.llm = async (): Promise<LlmReply> => ({ content: [{ type: "text", text: "CLEAN" }], stopReason: "end_turn", tokensIn: 1000, tokensOut: 1, usd: 0.25 })
  const message = (messageId: string, text: string): Inbound => ({
    platform: "slack",
    channel: "C0123ABCD",
    dm: false,
    thread: "1.1",
    messageId,
    externalUserId: "UALICE",
    text,
    mentionsBot: false,
  })

  const first = await handleInbound(ctx, message("1.1", "please look at the failing build"))
  const sessionId = first!.sessionId
  ctx.db.run("UPDATE sessions SET status = 'waiting', usage_usd = 0 WHERE id = ?", sessionId)
  const workspaceBefore = ctx.db.get<{ usd: number }>("SELECT usd FROM usage_daily WHERE day = ? AND bucket = ?", utcDay(), `workspace:${teamWs}`)!.usd

  const second = await handleInbound(ctx, message("1.2", "also check the deploy log"))
  expect(second).toMatchObject({ sessionId, action: "appended" })
  const workspaceAfter = ctx.db.get<{ usd: number }>("SELECT usd FROM usage_daily WHERE day = ? AND bucket = ?", utcDay(), `workspace:${teamWs}`)!.usd
  expect(workspaceAfter - workspaceBefore).toBeCloseTo(0.25)
  expect(ctx.db.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", sessionId)!.usage_usd).toBeCloseTo(0.25)
})
