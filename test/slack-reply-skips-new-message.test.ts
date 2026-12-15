import { expect, test } from "vitest"

import { createDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"
import { API_BASE, fakePlatform, type PlatformRequest } from "./platform.ts"

const ago = (seconds: number) => (Date.now() / 1000 - seconds).toFixed(6)

test("a message posted while a multi-page Slack pass runs is stored by a later sync even when an old thread got a reply meanwhile", async () => {
  const { ctx, root, team } = world()
  const recent = { ts: ago(600), user: "U1", text: "recent message" }
  const oldThread: Record<string, unknown> = { ts: ago(86400), user: "U1", text: "old thread", reply_count: 1, latest_reply: ago(7200) }
  const posted = { ts: "", user: "U2", text: "posted during the pass" }
  let channel: Record<string, unknown>[] = [recent, oldThread]
  await fakePlatform(ctx, {
    "GET /conversations.history": (request: PlatformRequest) => {
      if (request.query.cursor === "p2") {
        posted.ts = ago(60)
        oldThread.latest_reply = ago(30)
        oldThread.reply_count = 2
        channel = [posted, recent, oldThread]
        return { ok: true, messages: [oldThread] }
      }
      if (channel.length === 2) return { ok: true, messages: [recent], response_metadata: { next_cursor: "p2" } }
      return { ok: true, messages: channel.filter((m) => Number(m.ts) > Number(request.query.oldest)) }
    },
    "GET /conversations.replies": () => ({ ok: true, messages: [oldThread, { ts: oldThread.latest_reply, user: "U2", text: "a reply" }] }),
    "GET /users.info": (request: PlatformRequest) => ({ ok: true, user: { name: request.query.user } }),
  })
  const integrationId = createIntegration(ctx, root, { name: "slack", platform: "slack", config: { bot_token: "t", signing_secret: "s", api_base: API_BASE } })
  const { id } = createDataSource(ctx, root, {
    kind: "slack",
    name: "chat",
    integrationId,
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    sourceConfig: JSON.stringify({ channels: ["C0123ABCD"] }),
    acl: [{ kind: "group", id: team }],
  })

  await syncDataSource(ctx, id)
  await syncDataSource(ctx, id)

  const ids = ctx.db.all<{ doc_id: string }>("SELECT doc_id FROM data_source_documents WHERE data_source_id = ?", id).map((row) => row.doc_id)
  expect(ids).toContain(`C0123ABCD/${posted.ts}`)
})
