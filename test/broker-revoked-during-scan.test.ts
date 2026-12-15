import { expect, test } from "vitest"

import { dataSourceRead } from "../src/daemon/core/broker.ts"
import { createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import type { LlmReply } from "../src/daemon/llm/index.ts"
import { addSession, world } from "./helpers.ts"

test("a data source unlinked while its document is being scanned is not returned to the session", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  const { id } = createDataSource(ctx, root, {
    kind: "push",
    name: "vendor",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: team }],
  })
  upsertDocument(ctx, getDataSource(ctx, id)!, { docId: "d1", body: "confidential vendor pricing" })
  setResourceEnabled(ctx, alice, teamWs, "data_source", id, true)
  const session = addSession(ctx, teamWs, { actor: alice, mode: "plan", status: "running" })
  ctx.llm = async (): Promise<LlmReply> => {
    setResourceEnabled(ctx, alice, teamWs, "data_source", id, false)
    return { content: [{ type: "text", text: "CLEAN" }], stopReason: "end_turn", tokensIn: 1, tokensOut: 1, usd: 0 }
  }

  await expect(dataSourceRead(ctx, session, { dataSourceId: id, docId: "d1" })).rejects.toMatchObject({ code: "broker_denied" })
})
