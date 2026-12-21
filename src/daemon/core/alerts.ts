import type { Ctx } from "../context.ts"
import { nowIso } from "../crypto.ts"
import { dispatchExternal } from "./channels.ts"
import { consoleBase, notify } from "./notify.ts"

export const DAY_MS = 24 * 3_600_000

export function atMost(ctx: Ctx, every: "once" | "day", key: string, tell: () => void): void {
  const last = ctx.db.get<{ sent: string }>("SELECT sent FROM relay_alerts WHERE key = ?", key)
  const age = last ? Date.now() - Date.parse(last.sent) : Infinity
  if (last && (every === "once" || (age >= 0 && age < DAY_MS))) return
  ctx.db.tx(() => {
    ctx.db.run("INSERT INTO relay_alerts (key, sent) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET sent = excluded.sent", key, nowIso())
    tell()
  })
}

export function alertAdmins(ctx: Ctx, key: string, title: string, every: "once" | "day"): void {
  atMost(ctx, every, key, () => {
    const admins = ctx.db.all<{ id: string }>("SELECT id FROM users WHERE role = 'system_admin' AND disabled = 0").map(({ id }) => id)
    const url = `${consoleBase(ctx)}/settings/admin/relay`
    for (const id of admins) notify(ctx, id, "relay_problem", { workspaceId: null, sessionId: null, title, url })
    const payload = { event_type: "relay_problem", workspace_name: "hortus", session_title: null, console_url: url, title } as const
    ctx.db.after(() => void dispatchExternal(ctx, null, admins, payload))
  })
}

export const clearAlerts = (ctx: Ctx, prefix: string) => void ctx.db.run("DELETE FROM relay_alerts WHERE key GLOB ? || '*'", prefix)
