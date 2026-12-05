import { existsSync } from "node:fs"

import type { Ctx } from "../context.ts"
import type { SessionRow } from "../db/rows.ts"
import { getWorkspace } from "./acl.ts"

export const utcDay = (date = new Date()) => date.toISOString().slice(0, 10)

export function recordUsage(ctx: Ctx, workspaceId: string | null, tokens: number, usd: number): void {
  ctx.db.tx(() => {
    for (const bucket of ["global", ...(workspaceId ? [`workspace:${workspaceId}`] : [])]) {
      ctx.db.run(
        "INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, ?, ?, ?) ON CONFLICT(day, bucket) DO UPDATE SET tokens = tokens + excluded.tokens, usd = usd + excluded.usd",
        utcDay(),
        bucket,
        tokens,
        usd,
      )
    }
  })
}

export function spentToday(ctx: Ctx, bucket: string): number {
  return ctx.db.get<{ usd: number }>("SELECT usd FROM usage_daily WHERE day = ? AND bucket = ?", utcDay(), bucket)?.usd ?? 0
}

export type SpendBlock = "paused" | "global_daily_usd" | "workspace_daily_usd"

export function spendBlocked(ctx: Ctx, workspaceId: string | null): SpendBlock | null {
  if (existsSync(ctx.paths.paused)) return "paused"
  if (spentToday(ctx, "global") >= ctx.config.limits.global_daily_usd) return "global_daily_usd"
  const w = workspaceId ? getWorkspace(ctx, workspaceId) : undefined
  if (w && spentToday(ctx, `workspace:${w.id}`) >= w.daily_usd) return "workspace_daily_usd"
  return null
}

export type Cap = SpendBlock | "budget_usd" | "max_turns"

const CAP_TEXT: Record<Cap, string> = {
  paused: "hortus is paused by a System Admin. Nothing can start until it is resumed.",
  global_daily_usd: "Today's spending limit for this server has been reached. It resets at 00:00 UTC, or a System Admin can raise it.",
  workspace_daily_usd:
    "Today's spending limit for this workspace has been reached. It resets at 00:00 UTC, or it can be raised in the workspace's Budgets & limits settings.",
  budget_usd: "This session has used up its budget.",
  max_turns: "This session has reached its turn limit.",
}

export const capMessage = (cap: Cap) => CAP_TEXT[cap]

export function capReached(ctx: Ctx, session: Pick<SessionRow, "workspace_id" | "usage_usd" | "budget_usd" | "turns" | "max_turns">): Cap | null {
  return (
    spendBlocked(ctx, session.workspace_id) ??
    (session.usage_usd >= session.budget_usd ? "budget_usd" : session.turns >= session.max_turns ? "max_turns" : null)
  )
}

export type Cost = { tokensIn: number; tokensOut: number; usd: number }

export function moneyCap(ctx: Ctx, session: Parameters<typeof capReached>[1]): Exclude<Cap, "max_turns"> | null {
  const cap = capReached(ctx, session)
  return cap === "max_turns" ? null : cap
}

export function spend(ctx: Ctx, session: Pick<SessionRow, "id" | "workspace_id">, cost: Cost, turns = 0): void {
  ctx.db.tx(() => {
    ctx.db.run("UPDATE sessions SET usage_usd = usage_usd + ?, turns = turns + ? WHERE id = ?", cost.usd, turns, session.id)
    recordUsage(ctx, session.workspace_id, cost.tokensIn + cost.tokensOut, cost.usd)
  })
}
