import { expect, test } from "vitest"

import { dofRead } from "../src/daemon/core/broker.ts"
import { createDof, getDof, upsertDocument } from "../src/daemon/core/dofs.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import type { LlmReply } from "../src/daemon/llm/index.ts"
import { addSession, world } from "./helpers.ts"

test("a data source unlinked while its document is being scanned is not returned to the session", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  const { id } = createDof(ctx, root, {
    kind: "push",
    name: "vendor",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: team }],
  })
  upsertDocument(ctx, getDof(ctx, id)!, { docId: "d1", body: "confidential vendor pricing" })
  setResourceEnabled(ctx, alice, teamWs, "dof", id, true)
  const session = addSession(ctx, teamWs, { actor: alice, mode: "plan", status: "running" })
  ctx.llm = async (): Promise<LlmReply> => {
    setResourceEnabled(ctx, alice, teamWs, "dof", id, false)
    return { content: [{ type: "text", text: "CLEAN" }], stopReason: "end_turn", tokensIn: 1, tokensOut: 1, usd: 0 }
  }

  await expect(dofRead(ctx, session, { dofId: id, docId: "d1" })).rejects.toMatchObject({ code: "broker_denied" })
})
