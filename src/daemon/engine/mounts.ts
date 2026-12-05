import type { Ctx } from "../context.ts"
import { getLabeled, usable } from "../core/acl.ts"
import { envCollision } from "../core/resources.ts"
import type { WorkspaceRow } from "../db/rows.ts"
import { conflict } from "../errors.ts"

export const MAX_PLAN_BYTES = 32 * 1024

export function assertMountable(ctx: Ctx, w: WorkspaceRow, credentialIds: string[], mcpServerIds: string[]): void {
  for (const [kind, ids] of [
    ["credential", credentialIds],
    ["mcp_server", mcpServerIds],
  ] as const) {
    for (const id of ids) {
      if (!usable(ctx, w, kind, id)) throw conflict(`${getLabeled(ctx, kind, id)?.name ?? "A requested resource"} is no longer available in this workspace.`)
    }
  }
  const clash = envCollision(ctx, credentialIds)
  if (clash) throw conflict(`Credentials "${clash.names[0]}" and "${clash.names[1]}" both set ${clash.key}, so they can't be used together.`)
}
