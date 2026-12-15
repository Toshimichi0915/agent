import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

import type { Ctx } from "../context.ts"
import { upsertWorkspaceLog } from "../core/logs.ts"
import { emit } from "../core/notify.ts"
import { appendEvent, closeUnanswered, completeSession, failSession, isTerminal, NON_TERMINAL_SQL, sweepSubagents } from "../core/sessions.ts"
import { nowIso } from "../crypto.ts"
import type { SessionRow } from "../db/rows.ts"
import { now, removeTree } from "../fs-safe.ts"
import { restoreScrubbers } from "./scrub.ts"

export const RESTART_NOTICE = "hortus restarted while this session was working. Send a message to continue."

function pruneBlobs(ctx: Ctx, dir: string, table: "sessions" | "data_sources"): void {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (!ctx.db.get(`SELECT 1 FROM ${table} WHERE id = ?`, name)) now(removeTree(join(dir, name)))
  }
}

export function recoverSessions(ctx: Ctx): void {
  ctx.db.tx(() => {
    for (const session of ctx.db.all<SessionRow>("SELECT * FROM sessions WHERE status IN ('running', 'queued')")) {
      if (session.is_scheduled) {
        if (failSession(ctx, session.id, "daemon_restarted")) emit(ctx, "session_failed", { workspaceId: session.workspace_id, sessionId: session.id })
        continue
      }
      closeUnanswered(ctx, session, "interrupted")
      appendEvent(ctx, session, "system_notice", { text: RESTART_NOTICE })
      ctx.db.run("UPDATE sessions SET status = 'waiting', updated = ? WHERE id = ?", nowIso(), session.id)
      upsertWorkspaceLog(ctx, session.id)
    }
    for (const session of ctx.db.all<SessionRow>("SELECT * FROM sessions WHERE id IN (SELECT session_id FROM subagent_runs WHERE status = 'running')")) {
      const stopped = sweepSubagents(ctx, session.id, { status: "interrupted", error: "daemon_restarted" })
      if (stopped && !isTerminal(session.status))
        appendEvent(ctx, session, "system_notice", {
          text: `hortus restarted, which stopped ${stopped} subagent${stopped === 1 ? "" : "s"} that ${stopped === 1 ? "was" : "were"} still working.`,
        })
    }
    ctx.db.run(
      `UPDATE schedules SET active_session_id = NULL WHERE active_session_id IS NOT NULL AND active_session_id NOT IN (SELECT id FROM sessions WHERE ${NON_TERMINAL_SQL})`,
    )
  })
  restoreScrubbers(ctx)
  pruneBlobs(ctx, ctx.paths.sessionBlobs, "sessions")
  pruneBlobs(ctx, ctx.paths.dataSourceBlobs, "data_sources")
}

export function closeInactiveSessions(ctx: Ctx): void {
  const cutoff = new Date(Date.now() - ctx.config.limits.inactive_session_close_days * 86_400_000).toISOString()
  for (const { id } of ctx.db.all<{ id: string }>("SELECT id FROM sessions WHERE status = 'waiting' AND updated < ?", cutoff))
    if (!ctx.runtime.activeSubagents(id)) completeSession(ctx, id)
}
