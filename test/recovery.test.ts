import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { credentialEnv } from "../src/daemon/core/resources.ts"
import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import type { CredentialRow } from "../src/daemon/db/rows.ts"
import { closeInactiveSessions, recoverSessions, RESTART_NOTICE } from "../src/daemon/engine/recovery.ts"
import { hideSecretsOf } from "../src/daemon/engine/scrub.ts"
import { addSession, envCredential, notificationsOf, world } from "./helpers.ts"

const eventsOf = (ctx: Ctx, sessionId: string) =>
  ctx.db
    .all<{ kind: string; payload: string }>("SELECT kind, payload FROM session_events WHERE session_id = ? ORDER BY seq", sessionId)
    .map((e) => ({ kind: e.kind, ...(JSON.parse(e.payload) as object) }))

test("after a restart, interrupted interactive sessions wait with their open tool calls closed and scheduled runs fail", () => {
  const { ctx, alice, teamWs } = world()
  const running = addSession(ctx, teamWs, { actor: alice, status: "running", mode: "execution" })
  const queued = addSession(ctx, teamWs, { actor: alice, status: "queued" })
  const waiting = addSession(ctx, teamWs, { actor: alice, status: "waiting" })
  const approval = addSession(ctx, teamWs, { actor: alice, status: "awaiting_approval" })
  const scheduled = addSession(ctx, teamWs, { scheduled: true, status: "running" })
  appendEvent(ctx, { id: running, mode: "execution" }, "tool_call", { callId: "c1", name: "Bash", args: { command: "sleep 100" } })
  ctx.db.run(
    `INSERT INTO schedules (id, workspace_id, name, mode, prompt, rrule, dtstart, tzid, active_session_id, next_fire_at, created) VALUES
       ('sch_a', ?, 'a', 'plan', 'p', 'FREQ=DAILY', '2026-01-01T00:00:00', 'UTC', ?, '2099-01-01T00:00:00.000Z', ''),
       ('sch_b', ?, 'b', 'plan', 'p', 'FREQ=DAILY', '2026-01-01T00:00:00', 'UTC', ?, '2099-01-01T00:00:00.000Z', '')`,
    teamWs,
    scheduled,
    teamWs,
    approval,
  )

  recoverSessions(ctx)

  expect([running, queued, waiting, approval].map((id) => getSession(ctx, id)!.status)).toEqual(["waiting", "waiting", "waiting", "awaiting_approval"])
  expect(eventsOf(ctx, running).slice(-2)).toMatchObject([
    { kind: "tool_result", callId: "c1", output: "interrupted", synthetic: true },
    { kind: "system_notice", text: RESTART_NOTICE },
  ])
  expect(eventsOf(ctx, waiting)).toEqual([])
  expect(getSession(ctx, scheduled)).toMatchObject({ status: "failed", error: "daemon_restarted" })
  expect(ctx.db.all("SELECT event_type, session_id FROM notifications WHERE user_id = ?", alice.id)).toEqual([
    { event_type: "session_failed", session_id: scheduled },
  ])
  expect(ctx.db.all("SELECT id, active_session_id FROM schedules ORDER BY id")).toEqual([
    { id: "sch_a", active_session_id: null },
    { id: "sch_b", active_session_id: approval },
  ])
  expect(ctx.db.get<{ body: string }>("SELECT body FROM data_source_documents WHERE doc_id = ?", running)!.body).toContain("Status: waiting")
})

test("startup removes stored screenshots and attachments whose session or data source no longer exists", async () => {
  const { ctx, alice, teamWs } = world()
  const kept = addSession(ctx, teamWs, { actor: alice, status: "waiting" })
  for (const dir of [join(ctx.paths.sessionBlobs, kept), join(ctx.paths.sessionBlobs, "s_gone"), join(ctx.paths.dataSourceBlobs, "ds_gone")]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "blob"), "x")
  }
  recoverSessions(ctx)
  await expect.poll(() => existsSync(join(ctx.paths.sessionBlobs, "s_gone"))).toBe(false)
  await expect.poll(() => existsSync(join(ctx.paths.dataSourceBlobs, "ds_gone"))).toBe(false)
  expect(existsSync(join(ctx.paths.sessionBlobs, kept, "blob"))).toBe(true)
})

test("sessions left waiting for a week close quietly", () => {
  const { ctx, alice, teamWs } = world()
  const old = addSession(ctx, teamWs, { actor: alice, status: "waiting" })
  const recent = addSession(ctx, teamWs, { actor: alice, status: "waiting" })
  const pending = addSession(ctx, teamWs, { actor: alice, status: "awaiting_approval" })
  const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString()
  ctx.db.run("UPDATE sessions SET updated = ? WHERE id IN (?, ?)", eightDaysAgo, old, pending)
  closeInactiveSessions(ctx)
  expect([old, recent, pending].map((id) => getSession(ctx, id)!.status)).toEqual(["done", "waiting", "awaiting_approval"])
  expect(notificationsOf(ctx, alice.id)).toEqual([])
})

test("secrets a session has ever been given stay hidden after a restart, even once the credential is no longer attached", () => {
  const { ctx, alice, team, teamWs } = world()
  const credential = envCredential(ctx, alice, `group:${team}`, "deploy")
  const id = addSession(ctx, teamWs, { actor: alice, status: "waiting", mode: "plan" })
  const secret = credentialEnv(ctx, ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", credential)!).find((entry) => entry.secret)!.value
  hideSecretsOf(ctx, id, [credential])
  ctx.runtime.scrubbers.clear()

  recoverSessions(ctx)
  appendEvent(ctx, { id, mode: "plan" }, "tool_result", { callId: "c", name: "Read", output: `TOKEN=${secret}` })
  expect(JSON.stringify(eventsOf(ctx, id))).not.toContain(secret)
  expect(JSON.stringify(eventsOf(ctx, id))).toContain("[REDACTED:")
})
