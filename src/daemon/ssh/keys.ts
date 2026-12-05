import { createHash, createPublicKey } from "node:crypto"
import ssh2, { type ParsedKey } from "ssh2"

import { MAX_SSH_KEYS } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { getUser, isSysAdmin, requireActive } from "../core/acl.ts"
import { signedInUser } from "../core/auth.ts"
import { newId, nowIso, open, seal } from "../crypto.ts"
import type { SshKeyRow, UserRow } from "../db/rows.ts"
import { conflict, invalid, notFound } from "../errors.ts"
import { SAY, stopShells } from "./shells.ts"

const MIN_RSA_BITS = 2048
const KEY_TYPES = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"]
const USE_ED25519 = "Create an Ed25519 key with: ssh-keygen -t ed25519"
const ED25519_BLOB_BYTES = 4 + "ssh-ed25519".length + 4 + 32

const RFC4716_BEGIN = "---- BEGIN SSH2 PUBLIC KEY ----"
const RFC4716_END = "---- END SSH2 PUBLIC KEY ----"

function fromRfc4716(text: string): string | null {
  const all = text.split(/\r?\n/).map((line) => line.trim())
  if (all[0] !== RFC4716_BEGIN) return null
  if (all.filter((line) => line === RFC4716_BEGIN).length > 1) throw invalid("Paste one key at a time.")
  if (all.at(-1) !== RFC4716_END) throw invalid(`The key is incomplete. Copy everything from ${RFC4716_BEGIN} to ${RFC4716_END}.`)
  const lines = all.slice(1, -1).join("\n").replace(/\\\n/g, "").split("\n")
  const comment = lines.find((line) => /^comment:/i.test(line))?.replace(/^comment:\s*"?(.*?)"?$/i, "$1") ?? ""
  const data = lines.filter((line) => !line.includes(":")).join("")
  const blob = Buffer.from(data, "base64")
  const type = blob.length > 4 ? blob.subarray(4, 4 + blob.readUInt32BE(0)).toString("latin1") : ""
  return `${type} ${data} ${comment}`.trim()
}

export const fingerprintOf = (blob: Buffer) => `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`

export type PublicKey = { type: string; line: string; comment: string; fingerprint: string; parsed: ParsedKey }

export function parsePublicKey(text: string): PublicKey {
  const trimmed = fromRfc4716(text.trim()) ?? text.trim()
  if (!trimmed) throw invalid("Paste your public key.")
  if (/PRIVATE KEY/.test(trimmed)) throw invalid("That is a private key. Never share it. Paste the matching public key instead (the file ending in .pub).")
  if (/^PuTTY-User-Key-File-\d+:/m.test(trimmed)) {
    throw invalid(
      'That is a PuTTY private key file. Never share it. In PuTTYgen, copy the text under "Public key for pasting into OpenSSH authorized_keys file" instead.',
    )
  }
  if (/\n/.test(trimmed)) throw invalid("Paste one key at a time.")
  const words = trimmed.split(/\s+/)
  const typeAt = words.findIndex((word) => KEY_TYPES.includes(word) || word === "ssh-dss" || word.startsWith("sk-"))
  if (typeAt > 0) throw invalid("Remove the options before the key type (such as from=… or command=…). Only the key itself is needed.")
  if (typeAt < 0) throw invalid("This doesn't look like an SSH public key. It should start with ssh-ed25519, ecdsa-sha2-… or ssh-rsa.")
  const type = words[0]!
  if (type === "ssh-dss") throw invalid(`DSA keys are no longer considered safe. ${USE_ED25519}`)
  if (type.startsWith("sk-")) throw invalid(`hortus doesn't support security-key (sk-…) SSH keys yet. ${USE_ED25519}`)
  const parsed = ssh2.utils.parseKey(words.slice(0, 2).join(" "))
  if (parsed instanceof Error || Array.isArray(parsed) || parsed.type !== type || parsed.isPrivateKey())
    throw invalid("The key is incomplete or damaged. Copy all of it from your .pub file.")
  if (type === "ssh-rsa" && (createPublicKey(parsed.getPublicPEM()).asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
    throw invalid(`RSA keys must be at least ${MIN_RSA_BITS} bits. Create an Ed25519 key instead with: ssh-keygen -t ed25519`)
  }
  const blob = parsed.getPublicSSH()
  return { type, line: `${type} ${blob.toString("base64")}`, comment: words.slice(2).join(" "), fingerprint: fingerprintOf(blob), parsed }
}

export function addSshKey(ctx: Ctx, actor: UserRow, sessionHash: string, input: { name: string; publicKey: string }): string {
  const key = parsePublicKey(input.publicKey)
  const name = (input.name.trim() || key.comment.trim()).slice(0, 64).trim()
  if (!name) throw invalid("Give the key a name, such as the computer it's on.")
  const id = newId("sshk")
  ctx.db.tx(() => {
    const live = signedInUser(ctx, actor, sessionHash, true, "To add an SSH key, sign out and sign in again first. This proves it's really you.")
    if (ctx.db.get<{ n: number }>("SELECT count(*) AS n FROM user_ssh_keys WHERE user_id = ?", live.id)!.n >= MAX_SSH_KEYS) {
      throw conflict(`You can have up to ${MAX_SSH_KEYS} SSH keys. Delete one you no longer use first.`)
    }
    const existing = ctx.db.get<Pick<SshKeyRow, "user_id" | "name">>("SELECT user_id, name FROM user_ssh_keys WHERE fingerprint = ?", key.fingerprint)
    if (existing?.user_id === live.id) throw conflict(`You already added this key as “${existing.name}”. It is ready to use.`)
    if (existing) {
      throw conflict("This key is already registered to a hortus account. Each key can belong to only one account, so create a new key for this one.")
    }
    ctx.db.run(
      "INSERT INTO user_ssh_keys (id, user_id, name, public_key, fingerprint, created) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      live.id,
      name,
      key.line,
      key.fingerprint,
      nowIso(),
    )
  })
  return id
}

export function removeSshKey(ctx: Ctx, actor: UserRow, id: string): SshKeyRow {
  return ctx.db.tx(() => {
    const live = requireActive(ctx, actor.id)
    const row = ctx.db.get<SshKeyRow>("SELECT * FROM user_ssh_keys WHERE id = ?", id)
    if (!row || (row.user_id !== live.id && !isSysAdmin(live))) throw notFound("SSH key")
    ctx.db.run("DELETE FROM user_ssh_keys WHERE id = ?", id)
    ctx.db.after(() => stopShells(ctx, (shell) => shell.keyIds.has(id), SAY.keyDeleted))
    return row
  })
}

export function keyOwner(ctx: Ctx, fingerprint: string): { key: SshKeyRow; user: UserRow } | null {
  const key = ctx.db.get<SshKeyRow>("SELECT * FROM user_ssh_keys WHERE fingerprint = ?", fingerprint)
  const user = key ? getUser(ctx, key.user_id) : undefined
  return key && user && !user.disabled ? { key, user } : null
}

export function recordKeyUse(ctx: Ctx, keyId: string): void {
  ctx.db.run("UPDATE user_ssh_keys SET last_use = ? WHERE id = ?", nowIso(), keyId)
}

export function generateEd25519(): { private: string; public: string } {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync("ed25519")
    if (Buffer.from(pair.public.split(" ")[1]!, "base64").length === ED25519_BLOB_BYTES) return pair
  }
}

type HostKeyRow = { encrypted_private_key: Buffer; public_key: string; fingerprint: string }

export function hostKey(ctx: Ctx): { privateKey: string; fingerprint: string } {
  let row = ctx.db.get<HostKeyRow>("SELECT * FROM ssh_host_keys WHERE algorithm = 'ssh-ed25519'")
  if (!row) {
    const pair = generateEd25519()
    const parsed = ssh2.utils.parseKey(pair.public) as ParsedKey
    ctx.db.run(
      "INSERT OR IGNORE INTO ssh_host_keys (algorithm, encrypted_private_key, public_key, fingerprint, created) VALUES ('ssh-ed25519', ?, ?, ?, ?)",
      seal(ctx.key, pair.private),
      pair.public,
      fingerprintOf(parsed.getPublicSSH()),
      nowIso(),
    )
    row = ctx.db.get<HostKeyRow>("SELECT * FROM ssh_host_keys WHERE algorithm = 'ssh-ed25519'")!
  }
  return { privateKey: open(ctx.key, row.encrypted_private_key).toString("utf8"), fingerprint: row.fingerprint }
}

export const hostKeyFingerprint = (ctx: Ctx) =>
  ctx.db.get<{ fingerprint: string }>("SELECT fingerprint FROM ssh_host_keys WHERE algorithm = 'ssh-ed25519'")?.fingerprint ?? null
