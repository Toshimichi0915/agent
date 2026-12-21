import { changedKeys } from "../../shared/changes.ts"
import type { ScheduleSpec, Settings } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { voidApproval } from "./sessions.ts"

export type ApprovedChange<T> = { requireSameRevision(revision: number): void; decided(before: T, after: T): void }

const CHANGE_KIND = { schedule: "schedule_update", site: "web_site_update", service: "service_update" } as const
type Changeable = keyof typeof CHANGE_KIND

export function cancelChangeRequests(ctx: Ctx, what: Changeable, id: string, why: "changed" | "deleted" = "changed"): void {
  const pending = ctx.db.all<{ id: string }>(
    "SELECT id FROM approvals WHERE status = 'pending' AND kind = ? AND payload ->> ? = ?",
    CHANGE_KIND[what],
    `$.${what}.target.id`,
    id,
  )
  for (const approval of pending) voidApproval(ctx, approval.id, `${what}_${why}`)
}

export function keepServiceRequests(ctx: Ctx, id: string): void {
  ctx.db.run(
    `UPDATE approvals SET payload = json_set(payload, '$.service.target.revision', (SELECT revision FROM workspace_services WHERE id = ?))
     WHERE status = 'pending' AND kind = 'service_update' AND payload ->> '$.service.target.id' = ?`,
    id,
    id,
  )
}

export const onlySwitchesOff = (before: Settings<ScheduleSpec> | undefined, after: ScheduleSpec & { enabled?: boolean }) =>
  !!before?.enabled && after.enabled === false && before.checkKind === after.checkKind && before.checkWebSiteId === after.checkWebSiteId

export function applyChange<T extends object>(
  ctx: Ctx,
  target: { what: Changeable; id: string; revision: number },
  { before, after }: { before: T; after: T },
  write: () => void,
  approved?: ApprovedChange<T>,
): void {
  approved?.requireSameRevision(target.revision)
  const writes = !approved || changedKeys(before, after).length > 0
  if (writes) write()
  approved?.decided(before, after)
  if (writes) cancelChangeRequests(ctx, target.what, target.id)
}
