import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { evictSession } from "../src/daemon/core/sessions.ts"
import { createTrigger, handleInbound, type Inbound } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { settled } from "../src/daemon/engine/run.ts"
import { client, status } from "./client.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("a chat reply to a waiting session in an over-quota workspace leaves the session alive, like a Console reply does", async () => {
  const e = engineWorld([say("first answer")])
  const { ctx, root, alice, team, teamWs } = e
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
  const message = (messageId: string, text: string): Inbound => ({
    platform: "slack",
    channel: "C0123ABCD",
    dm: false,
    thread: "1700000000.000100",
    messageId,
    externalUserId: "UALICE",
    text,
    mentionsBot: false,
  })

  const started = await handleInbound(ctx, message("1700000000.000100", "look at the deploy script"))
  await settled(ctx)
  expect(e.row(started!.sessionId).status).toBe("waiting")
  evictSession(ctx, started!.sessionId, { closeMcp: true })
  await settled(ctx)

  const ws = getWorkspace(ctx, teamWs)!
  mkdirSync(join(ws.fs_path, "cache/npm"), { recursive: true })
  writeFileSync(join(ws.fs_path, "cache/npm/big.bin"), Buffer.alloc(1100 * 1024))
  ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", teamWs)

  expect(await status(client(ctx, alice).json("POST", `/api/sessions/${started!.sessionId}/messages`, { text: "and now?" }))).toBe(507)
  expect(e.row(started!.sessionId).status).toBe("waiting")

  await handleInbound(ctx, message("1700000001.000200", "and now?"))
  await settled(ctx)
  expect(e.row(started!.sessionId)).toMatchObject({ status: "waiting" })
})

test("a chat message in an over-quota workspace is refused like the Console's 507 instead of creating a session that fails at once", async () => {
  const e = engineWorld([say("never reached")])
  const { ctx, root, alice, team, teamWs } = e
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
  const ws = getWorkspace(ctx, teamWs)!
  mkdirSync(join(ws.fs_path, "cache/npm"), { recursive: true })
  writeFileSync(join(ws.fs_path, "cache/npm/big.bin"), Buffer.alloc(1100 * 1024))
  ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", teamWs)

  expect(await status(client(ctx, alice).json("POST", `/api/workspaces/${teamWs}/sessions`, { text: "look at the deploy script" }))).toBe(507)
  await handleInbound(ctx, {
    platform: "slack",
    channel: "C0123ABCD",
    dm: false,
    thread: "1700000000.000100",
    messageId: "1700000000.000100",
    externalUserId: "UALICE",
    text: "look at the deploy script",
    mentionsBot: false,
  })
  await settled(ctx)
  expect(ctx.db.all<{ status: string; error: string | null }>("SELECT status, error FROM sessions")).toEqual([])
})
