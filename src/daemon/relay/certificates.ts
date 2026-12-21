import { createSecureContext, type SecureContext, type SecureVersion } from "node:tls"

import type { RelayCertificate } from "../../shared/model.ts"
import { waitAtMost } from "../abortable.ts"
import type { Ctx } from "../context.ts"
import { nowIso } from "../crypto.ts"
import type { RelayAcmeOrderRow, RelayCertificateRow } from "../db/rows.ts"
import { certificatesIn } from "./dial.ts"
import { openKey } from "./store.ts"

const CIPHERS = "ECDHE+AESGCM:ECDHE+CHACHA20"
const GROUPS = ["X25519MLKEM768:X25519:P-384", "X25519:P-384"].find(isSupported)
const WAIT_MS = 12_000

function isSupported(ecdhCurve: string): boolean {
  try {
    createSecureContext({ ecdhCurve })
    return true
  } catch {
    return false
  }
}

export const serverContext = (key: string | Buffer, cert: string | Buffer, minVersion: SecureVersion = "TLSv1.2"): SecureContext =>
  createSecureContext({ key, cert, minVersion, ciphers: CIPHERS, ecdhCurve: GROUPS, honorCipherOrder: true })

const namesCovering = (name: string): [string, string] => [name, `*${name.slice(name.indexOf("."))}`]

const storedCertificate = (ctx: Ctx, name: string) =>
  ctx.db.get<RelayCertificateRow>(
    "SELECT * FROM relay_certificates WHERE name IN (?, ?) ORDER BY not_after > ? DESC, directory_url = ? DESC, not_after DESC LIMIT 1",
    ...namesCovering(name),
    nowIso(),
    ctx.config.relay.acme.directory_url,
  )

export const latestOrder = (ctx: Ctx, name: string) =>
  ctx.db.get<RelayAcmeOrderRow>(
    "SELECT * FROM relay_acme_orders WHERE name IN (?, ?) AND directory_url = ? AND started <= ? ORDER BY id DESC LIMIT 1",
    ...namesCovering(name),
    ctx.config.relay.acme.directory_url,
    nowIso(),
  )

export function nameOfCertificate(ctx: Ctx, host: string): string {
  const stored = storedCertificate(ctx, host)
  return stored && stored.not_after > nowIso() ? stored.name : host
}

export function certificateView(ctx: Ctx, name: string): RelayCertificate {
  const order = latestOrder(ctx, name)
  const stored = storedCertificate(ctx, name)
  return {
    name,
    validUntil: stored?.not_after ?? null,
    sha256: stored ? (certificatesIn(stored.chain)[0]?.fingerprint256 ?? null) : null,
    isOrdering: namesCovering(name).some((covering) => ctx.runtime.acmeOrders.has(covering)),
    error: order?.error ?? null,
    retryAt: order?.retry_at ?? null,
  }
}

export function certificateFor(ctx: Ctx, name: string, minVersion?: SecureVersion): SecureContext | null {
  const row = storedCertificate(ctx, name)
  if (!row) return null
  const cached = ctx.runtime.tlsContexts.get(`${row.name} ${minVersion}`)
  if (cached?.sealedKey.equals(row.encrypted_private_key)) return cached.context
  const key = openKey(ctx, row.encrypted_private_key).export({ format: "pem", type: "pkcs8" })
  const context = serverContext(key, row.chain, minVersion)
  ctx.runtime.tlsContexts.set(`${row.name} ${minVersion}`, { sealedKey: row.encrypted_private_key, context })
  return context
}

export async function certificateOrdered(ctx: Ctx, name: string): Promise<void> {
  const names = namesCovering(name)
  const ordered = () => names.map((covering) => ctx.runtime.acmeOrders.get(covering)?.done).find((done) => done)
  const isValid = () => !!ctx.db.get("SELECT 1 FROM relay_certificates WHERE name IN (?, ?) AND not_after > ?", ...names, nowIso())
  const until = performance.now() + WAIT_MS
  for (let order = ordered(); order && performance.now() < until && !isValid(); order = ordered()) await waitAtMost(until - performance.now(), order)
}
