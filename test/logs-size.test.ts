import { expect, test } from "vitest"

import { MAX_BODY_BYTES } from "../src/daemon/core/data-sources.ts"
import { upsertWorkspaceLog } from "../src/daemon/core/logs.ts"
import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import { addSession, world } from "./helpers.ts"

test("a past-session log stays within the 4 MB document limit every other writer obeys", () => {
  const { ctx, alice, teamWs } = world()
  const id = addSession(ctx, teamWs, { actor: alice, status: "waiting" })
  const session = getSession(ctx, id)!
  for (let i = 0; i < 6; i++) appendEvent(ctx, session, "trigger_msg", { text: `message ${i} ${"x".repeat(900_000)}` })

  upsertWorkspaceLog(ctx, id)

  const { n } = ctx.db.get<{ n: number }>("SELECT max(length(CAST(body AS BLOB))) AS n FROM data_source_documents WHERE doc_id = ?", id)!
  expect(n).toBeLessThanOrEqual(MAX_BODY_BYTES)
})
