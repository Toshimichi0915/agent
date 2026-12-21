import { createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto"
import { isDeepStrictEqual } from "node:util"

import type { Ctx } from "../context.ts"
import { nowIso, open, openJson, randomToken, seal, sealJson } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { RelayAcmeAccountRow, RelayEnrollmentRow } from "../db/rows.ts"
import { conflict } from "../errors.ts"
import { newIdentity } from "./identity.ts"
import type { Policy } from "./messages.ts"

const CONN_ID_MEMORY_MS = 10 * 60_000

export type ActiveEnrollment = RelayEnrollmentRow & { status: "enrolled" | "leaving"; instance_id: string; console_host: string }

export const activeEnrollment = (ctx: Ctx) => ctx.db.get<ActiveEnrollment>("SELECT * FROM relay_enrollments WHERE status != 'pending'")
export const pendingEnrollment = (ctx: Ctx) => ctx.db.get<RelayEnrollmentRow>("SELECT * FROM relay_enrollments WHERE status = 'pending'")

export const newTlsKey = (): KeyObject => generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey
export const sealKey = (ctx: Ctx, key: KeyObject): Buffer => seal(ctx.key, key.export({ format: "der", type: "pkcs8" }))
export const openKey = (ctx: Ctx, sealed: Buffer): KeyObject => createPrivateKey({ key: open(ctx.key, sealed), format: "der", type: "pkcs8" })

export const identityKey = (ctx: Ctx, row: RelayEnrollmentRow): KeyObject => openKey(ctx, row.encrypted_private_key)

export type Login = { device_code: string; user_code: string; verification_url: string; interval_s: number; expires: string }

type Attempt = { login?: boolean; fresh?: boolean }

export function beginEnrollment(ctx: Ctx, endpoint: string, tokenId: string | null, { login = false, fresh = false }: Attempt = {}): string {
  return ctx.db.tx(() => {
    const pending = pendingEnrollment(ctx)
    const isRetry = pending?.endpoint === endpoint && pending.token_id === tokenId && (pending.encrypted_login !== null) === login
    if (isRetry && !fresh) return pending.public_key
    const { publicKey, privateKey } = newIdentity()
    ctx.db.run("DELETE FROM relay_enrollments WHERE status = 'pending'")
    ctx.db.run(
      "INSERT INTO relay_enrollments (public_key, encrypted_private_key, status, endpoint, token_id) VALUES (?, ?, 'pending', ?, ?)",
      publicKey,
      seal(ctx.key, privateKey),
      endpoint,
      tokenId,
    )
    return publicKey
  })
}

export const ANOTHER_ENROLLMENT = "Another enrollment was started after this one. Finish that one, or start again."

export const pendingLogin = (ctx: Ctx): Login | null => {
  const sealed = pendingEnrollment(ctx)?.encrypted_login
  return sealed ? openJson<Login>(ctx.key, sealed) : null
}

export function saveLogin(ctx: Ctx, publicKey: string, login: Login): void {
  if (pendingEnrollment(ctx)?.public_key !== publicKey) throw conflict(ANOTHER_ENROLLMENT)
  ctx.db.run("UPDATE relay_enrollments SET encrypted_login = ? WHERE public_key = ?", sealJson(ctx.key, login), publicKey)
}

export type Enrolled = { instanceId: string; consoleHost: string; webBaseDomain: string | null; policy: Partial<Policy> }

export function completeEnrollment(ctx: Ctx, publicKey: string, { instanceId, consoleHost, webBaseDomain, policy }: Enrolled): void {
  ctx.db.tx(() => {
    if (pendingEnrollment(ctx)?.public_key !== publicKey) throw conflict(ANOTHER_ENROLLMENT)
    ctx.db.run("DELETE FROM relay_enrollments WHERE status != 'pending'")
    ctx.db.run(
      `UPDATE relay_enrollments SET status = 'enrolled', token_id = NULL, encrypted_login = NULL,
         instance_id = ?, console_host = ?, web_base_domain = ?, policy = ? WHERE public_key = ?`,
      instanceId,
      consoleHost,
      webBaseDomain,
      JSON.stringify(policy),
      publicKey,
    )
  })
}

export const storedPolicy = (ctx: Ctx) => json<Partial<Policy>>(activeEnrollment(ctx)?.policy ?? "{}")

export function savePolicy(ctx: Ctx, policy: Partial<Policy>): void {
  const before = storedPolicy(ctx)
  const next = { ...before, ...policy }
  if (isDeepStrictEqual(before, next)) return
  ctx.db.tx(() => ctx.db.run("UPDATE relay_enrollments SET policy = ? WHERE status != 'pending'", JSON.stringify(next)))
}

export function markJoined(ctx: Ctx): void {
  ctx.db.tx(() => ctx.db.run("UPDATE relay_enrollments SET joined = 1 WHERE status != 'pending'"))
}

export function startLeaving(ctx: Ctx): void {
  ctx.db.tx(() => ctx.db.run("UPDATE relay_enrollments SET status = 'leaving', leaving_since = ? WHERE status = 'enrolled' AND joined = 1", nowIso()))
}

export function cancelLeaving(ctx: Ctx): void {
  ctx.db.tx(() => ctx.db.run("UPDATE relay_enrollments SET status = 'enrolled', leaving_since = NULL WHERE status = 'leaving'"))
}

export function finishLeaving(ctx: Ctx): void {
  ctx.db.tx(() => ctx.db.run("UPDATE relay_enrollments SET status = 'enrolled', leaving_since = NULL, joined = 0 WHERE status = 'leaving'"))
}

export function wantPurge(ctx: Ctx, workspaceId: string, siteId: string): void {
  if (!activeEnrollment(ctx)) return
  ctx.db.tx(() =>
    ctx.db.run(
      `INSERT INTO relay_sites (site_id, purge_wanted_since, purge_count) SELECT id, ?, 1 FROM workspace_web_sites WHERE id = ? AND workspace_id = ?
       ON CONFLICT (site_id) DO UPDATE SET purge_wanted_since = COALESCE(purge_wanted_since, excluded.purge_wanted_since), purge_count = purge_count + 1`,
      nowIso(),
      siteId,
      workspaceId,
    ),
  )
}

const connIdCutoff = () => new Date(Date.now() - CONN_ID_MEMORY_MS).toISOString()

export function newConnId(ctx: Ctx): string {
  const id = randomToken(16)
  ctx.db.run("DELETE FROM relay_conn_ids WHERE created < ?", connIdCutoff())
  ctx.db.run("INSERT INTO relay_conn_ids (id, created) VALUES (?, ?)", id, nowIso())
  return id
}

export const isOwnConnId = (ctx: Ctx, id: string) => !!ctx.db.get("SELECT 1 FROM relay_conn_ids WHERE id = ? AND created >= ?", id, connIdCutoff())

export const acmeAccount = (ctx: Ctx, directoryUrl = ctx.config.relay.acme.directory_url) =>
  ctx.db.get<RelayAcmeAccountRow>("SELECT * FROM relay_acme_accounts WHERE directory_url = ?", directoryUrl)

export function acceptAcmeTerms(ctx: Ctx, directoryUrl = ctx.config.relay.acme.directory_url): void {
  ctx.db.tx(() =>
    ctx.db.run(
      `INSERT INTO relay_acme_accounts (directory_url, encrypted_private_key, terms_accepted) VALUES (?, ?, ?)
       ON CONFLICT (directory_url) DO UPDATE SET terms_accepted = excluded.terms_accepted`,
      directoryUrl,
      sealKey(ctx, newTlsKey()),
      nowIso(),
    ),
  )
}

export function saveAcmeAccountUrl(ctx: Ctx, url: string | null, directoryUrl = ctx.config.relay.acme.directory_url): void {
  ctx.db.run("UPDATE relay_acme_accounts SET account_url = ? WHERE directory_url = ?", url, directoryUrl)
}
