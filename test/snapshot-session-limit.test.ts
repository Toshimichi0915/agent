import { expect, test } from "vitest"

import { createWorkspace } from "../src/daemon/core/workspaces.ts"
import { buildSnapshot } from "../src/daemon/http/snapshot.ts"
import { addSession, world } from "./helpers.ts"

test("a member's sessions stay in their snapshot even when other workspaces have more than 1000 more recently updated sessions", () => {
  const { ctx, carol, alice, teamWs } = world()
  const carolWs = createWorkspace(ctx, carol, { name: "carol-ws", ownerKind: "user", ownerId: carol.id })
  const mine = addSession(ctx, carolWs, { actor: carol, status: "waiting" })
  ctx.db.run("UPDATE sessions SET updated = '2026-01-01T00:00:00.000Z' WHERE id = ?", mine)
  ctx.db.tx(() => {
    for (let i = 0; i < 1000; i++) addSession(ctx, teamWs, { actor: alice, status: "waiting" })
  })

  const snapshot = buildSnapshot(ctx, carol, "no-session")
  expect(snapshot.sessions.map((s) => s.id)).toContain(mine)
})
