import { expect, test } from "vitest"

import { client } from "./client.ts"
import { addSession, world } from "./helpers.ts"

// closeUnanswered() finds open tool calls with a correlated NOT EXISTS over json_extract(payload, '$.callId'):
// every tool_call row re-parses every tool_result payload, so the work grows with calls x results x payload size.
// better-sqlite3 is synchronous, so the whole daemon (HTTP, SSE, VM I/O, other sessions) stalls meanwhile.
// It runs on every Interrupt, Close, Abort, time/budget stop, voided approval and scheduled completion.
test("interrupting a long session does not freeze the daemon for seconds", async () => {
  const w = world()
  const id = addSession(w.ctx, w.teamWs, { actor: w.alice, status: "running", mode: "execution" })
  const output = "x".repeat(16 * 1024)
  w.ctx.db.tx(() => {
    for (let i = 0; i < 1500; i++) {
      const callId = `call_${i}`
      w.ctx.db.run(
        "INSERT INTO session_events (session_id, seq, mode, kind, payload, created) VALUES (?, ?, 'execution', 'tool_call', ?, '')",
        id,
        2 * i + 1,
        JSON.stringify({ callId, name: "Read", args: { path: `src/file${i}.ts` } }),
      )
      w.ctx.db.run(
        "INSERT INTO session_events (session_id, seq, mode, kind, payload, created) VALUES (?, ?, 'execution', 'tool_result', ?, '')",
        id,
        2 * i + 2,
        JSON.stringify({ callId, name: "Read", output, isError: false }),
      )
    }
  })

  const started = performance.now()
  await client(w.ctx, w.alice).json("POST", `/api/sessions/${id}/interrupt`)
  const elapsed = performance.now() - started

  expect(w.ctx.db.get<{ status: string }>("SELECT status FROM sessions WHERE id = ?", id)!.status).toBe("waiting")
  // Parsing every payload once is ~50 ms here; the quadratic query takes several seconds.
  expect(elapsed).toBeLessThan(1000)
})
