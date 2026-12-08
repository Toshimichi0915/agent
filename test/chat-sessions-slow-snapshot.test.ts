import { expect, test } from "vitest"

import { client } from "./client.ts"
import { addSession, world } from "./helpers.ts"

function workspaceWithLongSessions(first: { kind: "user_msg" | "trigger_msg"; payload: object }) {
  const w = world()
  const now = new Date().toISOString()
  w.ctx.db.tx(() => {
    for (let i = 0; i < 1000; i++) {
      const id = addSession(w.ctx, w.teamWs, { actor: w.alice, status: "done" })
      w.ctx.db.run(
        "INSERT INTO session_events (session_id, seq, mode, kind, payload, created) VALUES (?, 1, 'plan', ?, ?, ?)",
        id,
        first.kind,
        JSON.stringify(first.payload),
        now,
      )
      for (let seq = 2; seq < 300; seq++) {
        w.ctx.db.run(
          "INSERT INTO session_events (session_id, seq, mode, kind, payload, created) VALUES (?, ?, 'plan', 'tool_result', ?, ?)",
          id,
          seq,
          JSON.stringify({ name: "Read", output: "x".repeat(2000) }),
          now,
        )
      }
    }
  })
  return client(w.ctx, w.alice)
}

async function snapshotMs(api: ReturnType<typeof client>): Promise<number> {
  await api.json("GET", "/api/snapshot")
  let fastest = Infinity
  for (let i = 0; i < 5; i++) {
    const started = performance.now()
    await api.json("GET", "/api/snapshot")
    fastest = Math.min(fastest, performance.now() - started)
  }
  return fastest
}

test("the snapshot of a workspace full of sessions started from chat is about as fast as one full of sessions started by a person", async () => {
  const byPerson = await snapshotMs(workspaceWithLongSessions({ kind: "user_msg", payload: { text: "summarise the thread" } }))
  const fromChat = await snapshotMs(
    workspaceWithLongSessions({ kind: "trigger_msg", payload: { text: "summarise the thread", integrity: "TAINTED", confidentiality: "PUBLIC" } }),
  )
  expect(fromChat).toBeLessThan(byPerson * 2)
})
