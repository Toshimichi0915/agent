import { writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { compact } from "../src/daemon/engine/run.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import { say } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"

const TOOL_SCHEMA = [{ name: "Read", description: "Read a file.", inputSchema: { type: "object", properties: { path: { type: "string" } } } }]

test("compact does not run its toolChoice none retry when hortus is paused during the first compaction call", async () => {
  const { ctx, alice, teamWs } = world()
  const id = addSession(ctx, teamWs, { actor: alice })
  const session = getSession(ctx, id)!
  const w = getWorkspace(ctx, teamWs)!

  const seen: LlmCall[] = []
  ctx.llm = async (call) => {
    seen.push(call)
    if (seen.length === 1) {
      writeFileSync(ctx.paths.paused, "1")
      return {
        content: [
          { type: "text", text: "Let me check the files first." },
          { type: "tool_use", id: "call_1", name: "Read", input: { path: "README.md" } },
        ],
        stopReason: "tool_use",
        tokensIn: 100,
        tokensOut: 20,
        usd: 0.01,
      }
    }
    return say("Summary.")
  }

  const ok = await compact(ctx, session, w, {
    system: "sys",
    schema: TOOL_SCHEMA,
    names: new Set(["Read"]),
    trigger: "auto",
    still: () => getSession(ctx, id) ?? null,
    messages: [{ role: "user", content: [{ type: "text", text: "help" }] }],
  })

  expect(seen).toHaveLength(1)
  expect(ok).toBe(false)
  const events = ctx.db.all("SELECT * FROM session_events WHERE session_id = ? AND kind = 'context_compaction'", id)
  expect(events).toHaveLength(0)
})

test("compact does not run its toolChoice none retry after the first compaction call exhausts the session budget", async () => {
  const { ctx, alice, teamWs } = world()
  const id = addSession(ctx, teamWs, { actor: alice })
  ctx.db.run("UPDATE sessions SET budget_usd = 0.05 WHERE id = ?", id)
  const session = getSession(ctx, id)!
  const w = getWorkspace(ctx, teamWs)!

  const seen: LlmCall[] = []
  ctx.llm = async (call) => {
    seen.push(call)
    if (seen.length === 1) {
      return {
        content: [
          { type: "text", text: "Let me check the files first." },
          { type: "tool_use", id: "call_1", name: "Read", input: { path: "README.md" } },
        ],
        stopReason: "tool_use",
        tokensIn: 1000,
        tokensOut: 20,
        usd: 0.06,
      }
    }
    return say("Summary.")
  }

  const ok = await compact(ctx, session, w, {
    system: "sys",
    schema: TOOL_SCHEMA,
    names: new Set(["Read"]),
    trigger: "auto",
    still: () => getSession(ctx, id) ?? null,
    messages: [{ role: "user", content: [{ type: "text", text: "help" }] }],
  })

  expect(seen).toHaveLength(1)
  expect(ok).toBe(false)
  const events = ctx.db.all("SELECT * FROM session_events WHERE session_id = ? AND kind = 'context_compaction'", id)
  expect(events).toHaveLength(0)
})
