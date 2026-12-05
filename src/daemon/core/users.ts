import { randomBytes } from "node:crypto"

import type { Platform, Role } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { nowIso, sha256hex } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { conflict, invalid, notFound } from "../errors.ts"
import { getUser, requireSysAdmin } from "./acl.ts"
import { normalizeInvite } from "./auth.ts"
import { onSysAdminDemoted, onUserDisabled } from "./revocation.ts"

function target(ctx: Ctx, userId: string): UserRow {
  const user = getUser(ctx, userId)
  if (!user) throw notFound("User")
  return user
}

function assertAnotherSysAdmin(ctx: Ctx, user: UserRow): void {
  if (user.role !== "system_admin" || user.disabled) return
  const others = ctx.db.get<{ n: number }>("SELECT count(*) AS n FROM users WHERE role = 'system_admin' AND disabled = 0 AND id != ?", user.id)!.n
  if (!others) throw conflict("At least one active System Admin is required.")
}

export function setUserRole(ctx: Ctx, actor: UserRow, userId: string, role: Role): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const user = target(ctx, userId)
    if (user.role === role) return
    if (role === "member") assertAnotherSysAdmin(ctx, user)
    ctx.db.run("UPDATE users SET role = ? WHERE id = ?", role, userId)
    if (role === "member") onSysAdminDemoted(ctx, userId)
  })
}

export function setUserDisabled(ctx: Ctx, actor: UserRow, userId: string, disabled: boolean): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const user = target(ctx, userId)
    if (!!user.disabled === disabled) return
    if (disabled) assertAnotherSysAdmin(ctx, user)
    ctx.db.run("UPDATE users SET disabled = ? WHERE id = ?", disabled ? 1 : 0, userId)
    if (disabled) onUserDisabled(ctx, userId)
  })
}

export function setExternalId(ctx: Ctx, actor: UserRow, userId: string, platform: Platform, externalId: string | null): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    target(ctx, userId)
    const value = externalId?.trim()
    ctx.db.run("DELETE FROM user_external_ids WHERE user_id = ? AND platform = ?", userId, platform)
    if (!value) return
    if (ctx.db.get("SELECT 1 FROM user_external_ids WHERE platform = ? AND external_id = ?", platform, value)) {
      throw conflict("That ID is already linked to another user.")
    }
    ctx.db.run("INSERT INTO user_external_ids (user_id, platform, external_id) VALUES (?, ?, ?)", userId, platform, value)
  })
}

export const inviteId = (codeHash: string) => codeHash.slice(0, 12)

export function createInvite(ctx: Ctx, actor: UserRow | "operator", input: { role: Role; days: number }): { id: string; code: string; expiresAt: string } {
  return ctx.db.tx(() => {
    if (actor !== "operator") requireSysAdmin(ctx, actor)
    if (!(input.days >= 1 && input.days <= 30)) throw invalid("Invites can be valid for 1 to 30 days.")
    const code = randomBytes(12)
      .toString("hex")
      .replace(/(.{8})(?=.)/g, "$1-")
    const expiresAt = new Date(Date.now() + input.days * 24 * 3600 * 1000).toISOString()
    ctx.db.run("DELETE FROM enroll_codes WHERE expires_at <= ?", nowIso())
    ctx.db.run(
      "INSERT INTO enroll_codes (code_hash, role, created_by, expires_at) VALUES (?, ?, ?, ?)",
      sha256hex(normalizeInvite(code)),
      input.role,
      actor === "operator" ? null : actor.id,
      expiresAt,
    )
    return { id: inviteId(sha256hex(normalizeInvite(code))), code, expiresAt }
  })
}

export function revokeInvite(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    if (!ctx.db.run("DELETE FROM enroll_codes WHERE substr(code_hash, 1, 12) = ?", id).changes) throw notFound("Invite")
  })
}
