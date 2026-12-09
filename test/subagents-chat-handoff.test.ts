import { expect, test } from "vitest"

import { createIntegration } from "../src/daemon/core/integrations.ts"
import { createTrigger, handleInbound, type Inbound } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { settled } from "../src/daemon/engine/run.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const isChild = (call: LlmCall) => !!call.cacheKey?.startsWith("hortus:subagent:")

test("a chat reply from another member can't take over a session while subagents work for the first person, because a chat message can't confirm stopping them", async () => {
  let release = () => {}
  const child = new Promise<LlmReply>((resolve) => (release = () => resolve(say("Alice's findings"))))
  const parent = [use(["subagent", { tasks: [{ description: "Alice's job", prompt: "Alice's job" }], background: true }]), say("Started."), say("Hi Bob.")]
  const e = engineWorld([])
  e.llm.script.push(...Array.from({ length: 20 }, () => (call: LlmCall) => (isChild(call) ? child : (parent.shift() ?? say("ok")))))
  const { ctx, root, alice, bob, team, teamWs } = e
  const slack = createIntegration(ctx, root, { name: "slack", platform: "slack", config: { bot_token: "t", signing_secret: "s" } })
  createTrigger(ctx, root, {
    name: "eng",
    integrationId: slack,
    externalChannelId: "C0123ABCD",
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    triggerMode: "all",
    acl: [{ kind: "group", id: team }],
    workspaceId: teamWs,
  })
  setExternalId(ctx, root, alice.id, "slack", "UALICE")
  setExternalId(ctx, root, bob.id, "slack", "UBOB")
  const message = (messageId: string, user: string, text: string): Inbound => ({
    platform: "slack",
    channel: "C0123ABCD",
    dm: false,
    thread: "1700000000.000100",
    messageId,
    externalUserId: user,
    text,
    mentionsBot: false,
  })

  const started = await handleInbound(ctx, message("1700000000.000100", "UALICE", "research the deploy script"))
  await settled(ctx)
  const id = started!.sessionId
  expect(e.row(id).status).toBe("waiting")
  expect(ctx.runtime.activeSubagents(id, true)).toBe(1)

  expect(await handleInbound(ctx, message("1700000001.000200", "UBOB", "my turn"))).toMatchObject({ action: "busy" })
  await settled(ctx)
  expect(e.row(id).current_actor_user_id).toBe(alice.id)
  expect(ctx.db.get<{ status: string }>("SELECT status FROM subagent_runs")!.status).toBe("running")
  release()
})
