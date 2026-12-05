import { expect, test } from "vitest"

import { dofRead } from "../src/daemon/core/broker.ts"
import { createDof, getDof, updateDof, upsertDocument, type DofInput } from "../src/daemon/core/dofs.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { addSession, world } from "./helpers.ts"
import { API_BASE, fakeLlm } from "./platform.ts"

test("a synced source an admin changes from TAINTED back to CLEAN is read as CLEAN (no paid scan, no TAINTED label)", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  const integrationId = createIntegration(ctx, root, {
    name: "slack",
    platform: "slack",
    config: { bot_token: "xoxb", signing_secret: "s", api_base: API_BASE },
  })
  const input: DofInput = {
    name: "eng",
    integrationId,
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    sourceConfig: JSON.stringify({ channels: ["C0123ABCD"] }),
    acl: [{ kind: "group", id: team }],
  }
  const { id } = createDof(ctx, root, { ...input, kind: "slack" })
  upsertDocument(ctx, getDof(ctx, id)!, { docId: "C0123ABCD/1700000000.000100", title: "deploy", body: "the deploy script moved to ops/deploy.sh" })
  setResourceEnabled(ctx, alice, teamWs, "dof", id, true)

  updateDof(ctx, root, id, { ...input, integrity: "CLEAN" })
  const llm = fakeLlm(ctx)
  const session = addSession(ctx, teamWs, { actor: alice, mode: "plan", status: "running" })
  await dofRead(ctx, session, { dofId: id, docId: "C0123ABCD/1700000000.000100" })

  expect(llm).toHaveLength(0)
  expect(ctx.db.get("SELECT integrity FROM session_accesses WHERE session_id = ?", session)).toEqual({ integrity: "CLEAN" })
})
