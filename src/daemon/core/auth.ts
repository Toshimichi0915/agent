import { createHmac, timingSafeEqual } from "node:crypto"
import { isIP, type Socket } from "node:net"
import { hash, verify } from "@node-rs/argon2"
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server"
import ipaddr from "ipaddr.js"
import { RateLimiterMemory } from "rate-limiter-flexible"

import { FRESH_SIGN_IN_MIN, type Role } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso, randomToken, sha256hex } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { ApiError, conflict, forbidden, invalid, notFound } from "../errors.ts"
import { getUser, requireSysAdmin } from "./acl.ts"
import { visitOf } from "./visits.ts"

const USERNAME = /^[a-z0-9_-]{2,32}$/
export const MIN_PASSWORD_LENGTH = 12
export const IDLE_MS = 30 * 24 * 3600 * 1000
const CEREMONY_MS = 5 * 60 * 1000
const RENEW_MS = 60_000
const FRESH_SIGN_IN_MS = FRESH_SIGN_IN_MIN * 60 * 1000
const WINDOW_S = 15 * 60

type Ceremony = { purpose: "enroll" | "add" | "login"; challenge: string; userId: string | null; username?: string; expires: number }
type PasskeyRow = { id: string; user_id: string; public_key: string; counter: number }
export type ClientMeta = { address: string; device: string }

export type AuthState = {
  byIp: RateLimiterMemory
  byUsername: RateLimiterMemory
  byAccount: RateLimiterMemory
  ceremoniesByIp: RateLimiterMemory
  passwordResets: Map<string, number>
  usedCeremonies: Map<string, number>
  dummyHash?: Promise<string>
}

export const createAuthState = (): AuthState => ({
  byIp: new RateLimiterMemory({ points: 30, duration: WINDOW_S }),
  byUsername: new RateLimiterMemory({ points: 10, duration: WINDOW_S }),
  byAccount: new RateLimiterMemory({ points: 100, duration: WINDOW_S }),
  ceremoniesByIp: new RateLimiterMemory({ points: 60, duration: WINDOW_S }),
  passwordResets: new Map(),
  usedCeremonies: new Map(),
})

const badCredentials = () => new ApiError(401, "bad_credentials", "Incorrect username or password.")
const disabledAccount = () => new ApiError(403, "disabled", "This account is disabled. Contact a System Admin.")

export function trustsProxy(ctx: Ctx): boolean {
  const { listen, tls, trust_proxy } = ctx.config.console
  const host = listen.slice(0, listen.lastIndexOf(":")).replace(/^\[|\]$/g, "")
  const loopback = host === "localhost" || (ipaddr.isValid(host) && ipaddr.process(host).range() === "loopback")
  return trust_proxy && !tls && loopback
}

export function clientAddress(ctx: Ctx, socket: Socket | undefined, forwardedFor: string | undefined): string {
  const visit = visitOf(socket)
  if (visit) return visit.address
  const forwarded = forwardedFor?.split(",").pop()?.trim()
  if (trustsProxy(ctx) && forwarded && ipaddr.isValid(forwarded)) return forwarded
  return socket?.remoteAddress ?? "unknown"
}

export function ipKey(address: string): string {
  if (!ipaddr.isValid(address)) return address
  const ip = ipaddr.process(address)
  return ip.kind() === "ipv4" ? ip.toString() : `${ip.toNormalizedString().split(":").slice(0, 4).join(":")}::/64`
}

async function consume(limiter: RateLimiterMemory, key: string): Promise<void> {
  try {
    await limiter.consume(key)
  } catch {
    throw new ApiError(429, "rate_limited", "Too many sign-in attempts. Try again in a few minutes.")
  }
}

export function normalizeUsername(raw: string): string {
  const username = raw.trim().toLowerCase()
  if (!USERNAME.test(username)) throw invalid("Usernames use 2–32 lowercase letters, digits, - or _.")
  return username
}

function assertPassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) throw invalid(`Choose a password with at least ${MIN_PASSWORD_LENGTH} characters.`)
}

export function createConsoleSession(ctx: Ctx, userId: string, meta: ClientMeta): string {
  const token = randomToken()
  const now = nowIso()
  ctx.db.tx(() =>
    ctx.db.run(
      "INSERT INTO console_sessions (hash, user_id, device, address, created, last_seen) VALUES (?, ?, ?, ?, ?, ?)",
      sha256hex(token),
      userId,
      meta.device,
      meta.address,
      now,
      now,
    ),
  )
  return token
}

function openSession(ctx: Ctx, userId: string, meta: ClientMeta, stillValid: (live: UserRow) => boolean = () => true): string {
  return ctx.db.tx(() => {
    const live = ctx.db.get<UserRow>("SELECT * FROM users WHERE id = ?", userId)
    if (!live || !stillValid(live)) throw badCredentials()
    if (live.disabled) throw disabledAccount()
    return createConsoleSession(ctx, live.id, meta)
  })
}

export function authenticate(ctx: Ctx, token: string): { user: UserRow; sessionHash: string; renewed: boolean } | undefined {
  return authenticateHash(ctx, sha256hex(token))
}

export function authenticateHash(ctx: Ctx, sessionHash: string): { user: UserRow; sessionHash: string; renewed: boolean } | undefined {
  const row = ctx.db.get<{ user_id: string; last_seen: string }>("SELECT user_id, last_seen FROM console_sessions WHERE hash = ?", sessionHash)
  if (!row) return undefined
  const idle = Date.now() - Date.parse(row.last_seen)
  if (idle > IDLE_MS) {
    ctx.db.run("DELETE FROM console_sessions WHERE hash = ?", sessionHash)
    return undefined
  }
  const user = ctx.db.get<UserRow>("SELECT * FROM users WHERE id = ?", row.user_id)
  if (!user || user.disabled) return undefined
  const renewed = idle > RENEW_MS
  if (renewed) ctx.db.run("UPDATE console_sessions SET last_seen = ? WHERE hash = ?", nowIso(), sessionHash)
  return { user, sessionHash, renewed }
}

export const sessionCookieName = (ctx: Ctx) => (new URL(ctx.config.console.base_url).protocol === "https:" ? "__Host-hortus" : "hortus")

export function logout(ctx: Ctx, sessionHash: string, userId: string): void {
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM console_sessions WHERE hash = ?", sessionHash)
    ctx.db.after(() => ctx.embeddings.forgetPaletteQueries(userId))
  })
}

export async function login(ctx: Ctx, input: { username: string; password: string } & ClientMeta): Promise<string> {
  const username = input.username.trim().toLowerCase()
  const account = `${username}|${ctx.auth.passwordResets.get(username) ?? 0}`
  const guesses = `${account}|${ipKey(input.address)}`
  const familiar = ctx.db
    .all<{ address: string | null }>(
      "SELECT s.address FROM console_sessions s JOIN users u ON u.id = s.user_id WHERE u.username = ? AND s.last_seen > ?",
      username,
      new Date(Date.now() - IDLE_MS).toISOString(),
    )
    .some((session) => session.address && ipKey(session.address) === ipKey(input.address))
  await consume(ctx.auth.byIp, ipKey(input.address))
  await consume(ctx.auth.byUsername, guesses)
  if (!familiar) await consume(ctx.auth.byAccount, account)
  const user = ctx.db.get<UserRow>("SELECT * FROM users WHERE username = ?", username)
  ctx.auth.dummyHash ??= hash("hortus-dummy-password")
  const ok = await verify(user?.password_hash ?? (await ctx.auth.dummyHash), input.password).catch(() => false)
  if (!user?.password_hash || !ok) throw badCredentials()
  const token = openSession(ctx, user.id, input, (live) => live.password_hash === user.password_hash)
  await ctx.auth.byUsername.delete(guesses)
  return token
}

function insertUser(ctx: Ctx, user: { id: string; username: string; passwordHash: string | null; role: Role }): void {
  if (ctx.db.get("SELECT 1 FROM users WHERE username = ?", user.username)) throw conflict("That username is already taken.")
  ctx.db.run(
    "INSERT INTO users (id, username, password_hash, role, created) VALUES (?, ?, ?, ?, ?)",
    user.id,
    user.username,
    user.passwordHash,
    user.role,
    nowIso(),
  )
}

export async function initAdmin(ctx: Ctx, input: { username: string; password: string }): Promise<UserRow> {
  const username = normalizeUsername(input.username)
  assertPassword(input.password)
  const passwordHash = await hash(input.password)
  return ctx.db.tx(() => {
    if (ctx.db.get("SELECT 1 FROM users")) throw conflict("hortus is already initialized.")
    const id = newId("u")
    insertUser(ctx, { id, username, passwordHash, role: "system_admin" })
    return ctx.db.get<UserRow>("SELECT * FROM users WHERE id = ?", id)!
  })
}

export const normalizeInvite = (code: string) => code.toLowerCase().replace(/[^0-9a-f]/g, "")

function liveInvite(ctx: Ctx, code: string): { code_hash: string; role: Role } {
  const row = ctx.db.get<{ code_hash: string; role: Role; expires_at: string }>(
    "SELECT * FROM enroll_codes WHERE code_hash = ?",
    sha256hex(normalizeInvite(code)),
  )
  if (!row) throw invalid("This invite code is not valid.")
  if (Date.parse(row.expires_at) <= Date.now()) throw invalid("This invite code has expired. Ask a System Admin for a new one.")
  return row
}

function webauthn(ctx: Ctx) {
  const url = new URL(ctx.config.console.base_url)
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")))
    throw conflict(
      "Passkeys need the Console's address (console.base_url) to be a host name, not an IP address. Sign in with a password, or ask a System Admin to change it.",
    )
  return { rpID: url.hostname, origin: url.origin }
}

const ceremonySeal = (ctx: Ctx, body: string) => createHmac("sha256", ctx.key).update(`passkey-ceremony:${body}`).digest("base64url")

function startCeremony(ctx: Ctx, purpose: Ceremony["purpose"], challenge: string, userId: string | null, username?: string): string {
  const body = Buffer.from(JSON.stringify({ purpose, challenge, userId, username, expires: Date.now() + CEREMONY_MS } satisfies Ceremony)).toString("base64url")
  return `${body}.${ceremonySeal(ctx, body)}`
}

function finishCeremony(ctx: Ctx, id: string, purpose: Ceremony["purpose"]): Ceremony {
  const expired = invalid("The passkey prompt expired. Try again.")
  const now = Date.now()
  const used = ctx.auth.usedCeremonies
  for (const [seen, expires] of used) if (expires <= now) used.delete(seen)
  const [body = "", seal = "", ...extra] = id.split(".")
  const expected = Buffer.from(ceremonySeal(ctx, body))
  const given = Buffer.from(seal)
  if (extra.length || given.length !== expected.length || !timingSafeEqual(given, expected) || used.has(seal)) throw expired
  const ceremony = JSON.parse(Buffer.from(body, "base64url").toString()) as Ceremony
  if (ceremony.purpose !== purpose || ceremony.expires <= now) throw expired
  used.set(seal, ceremony.expires)
  return ceremony
}

async function registrationOptions(ctx: Ctx, purpose: "enroll" | "add", user: { id: string; username: string }) {
  const existing = ctx.db.all<{ id: string }>("SELECT id FROM passkeys WHERE user_id = ?", user.id)
  const options = await (
    await import("@simplewebauthn/server")
  ).generateRegistrationOptions({
    rpName: "hortus",
    rpID: webauthn(ctx).rpID,
    userName: user.username,
    userID: Buffer.from(user.id),
    attestationType: "none",
    excludeCredentials: existing,
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  })
  return { ceremonyId: startCeremony(ctx, purpose, options.challenge, user.id, user.username), options }
}

async function verifyRegistration(ctx: Ctx, purpose: "enroll" | "add", ceremonyId: string, response: RegistrationResponseJSON) {
  const ceremony = finishCeremony(ctx, ceremonyId, purpose)
  const { rpID, origin } = webauthn(ctx)
  const result = await (
    await import("@simplewebauthn/server")
  )
    .verifyRegistrationResponse({
      response,
      expectedChallenge: ceremony.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false,
    })
    .catch(() => undefined)
  if (!result?.verified || !result.registrationInfo || !ceremony.userId) throw invalid("The passkey could not be verified.")
  const { credential } = result.registrationInfo
  return {
    userId: ceremony.userId,
    username: ceremony.username,
    id: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString("base64url"),
    counter: credential.counter,
  }
}

function insertPasskey(ctx: Ctx, passkey: { userId: string; id: string; publicKey: string; counter: number }, device: string): void {
  if (ctx.db.get("SELECT 1 FROM passkeys WHERE id = ?", passkey.id)) throw conflict("This passkey is already registered.")
  ctx.db.run(
    "INSERT INTO passkeys (id, user_id, public_key, counter, device, created) VALUES (?, ?, ?, ?, ?, ?)",
    passkey.id,
    passkey.userId,
    passkey.publicKey,
    passkey.counter,
    device.trim().slice(0, 64) || "Passkey",
    nowIso(),
  )
}

export async function enrollPasskeyOptions(ctx: Ctx, input: { code: string; username: string } & ClientMeta) {
  await consume(ctx.auth.ceremoniesByIp, ipKey(input.address))
  liveInvite(ctx, input.code)
  const username = normalizeUsername(input.username)
  if (ctx.db.get("SELECT 1 FROM users WHERE username = ?", username)) throw conflict("That username is already taken.")
  return registrationOptions(ctx, "enroll", { id: newId("u"), username })
}

export async function enroll(
  ctx: Ctx,
  input: { code: string; username: string; password?: string; passkey?: { ceremonyId: string; response: RegistrationResponseJSON } } & ClientMeta,
): Promise<string> {
  await consume(ctx.auth.byIp, ipKey(input.address))
  const username = normalizeUsername(input.username)
  liveInvite(ctx, input.code)
  if (!input.password && !input.passkey) throw invalid("Choose a password or a passkey.")
  if (input.password) assertPassword(input.password)
  const passwordHash = input.password ? await hash(input.password) : null
  const passkey = input.passkey ? await verifyRegistration(ctx, "enroll", input.passkey.ceremonyId, input.passkey.response) : undefined
  if (passkey && passkey.username !== username) throw invalid("The passkey was set up for a different username. Set it up again.")
  const userId = ctx.db.tx(() => {
    const invite = liveInvite(ctx, input.code)
    ctx.db.run("DELETE FROM enroll_codes WHERE code_hash = ?", invite.code_hash)
    const id = passkey?.userId ?? newId("u")
    insertUser(ctx, { id, username, passwordHash, role: invite.role })
    if (passkey) insertPasskey(ctx, passkey, input.device)
    return id
  })
  return createConsoleSession(ctx, userId, input)
}

export function passkeyRegistrationOptions(ctx: Ctx, user: UserRow, sessionHash: string) {
  webauthn(ctx)
  return registrationOptions(ctx, "add", signedInUser(ctx, user, sessionHash, true))
}

export function signedInUser(
  ctx: Ctx,
  user: UserRow,
  sessionHash: string,
  fresh: boolean,
  staleMessage = "To change how you sign in, sign out and sign in again first.",
): UserRow {
  const live = ctx.db.get<UserRow>("SELECT * FROM users WHERE id = ?", user.id)
  const session = ctx.db.get<{ created: string }>("SELECT created FROM console_sessions WHERE hash = ? AND user_id = ?", sessionHash, user.id)
  if (!live || live.disabled || !session) throw new ApiError(401, "unauthorized", "Your session ended. Sign in and try again.")
  if (fresh && Date.now() - Date.parse(session.created) > FRESH_SIGN_IN_MS) {
    throw new ApiError(403, "reauth_required", staleMessage)
  }
  return live
}

async function provePassword(ctx: Ctx, user: UserRow, current: string | undefined): Promise<void> {
  await consume(ctx.auth.byUsername, user.username)
  if (!current || !(await verify(user.password_hash!, current).catch(() => false)))
    throw new ApiError(403, "bad_credentials", "Your current password is incorrect.")
  await ctx.auth.byUsername.delete(user.username)
}

export async function addPasskey(
  ctx: Ctx,
  user: UserRow,
  input: { ceremonyId: string; response: RegistrationResponseJSON; device: string; sessionHash: string },
): Promise<void> {
  signedInUser(ctx, user, input.sessionHash, true)
  const passkey = await verifyRegistration(ctx, "add", input.ceremonyId, input.response)
  if (passkey.userId !== user.id) throw forbidden()
  ctx.db.tx(() => {
    signedInUser(ctx, user, input.sessionHash, true)
    insertPasskey(ctx, passkey, input.device)
  })
}

export async function passkeyLoginOptions(ctx: Ctx, client: ClientMeta) {
  await consume(ctx.auth.ceremoniesByIp, ipKey(client.address))
  const options = await (await import("@simplewebauthn/server")).generateAuthenticationOptions({ rpID: webauthn(ctx).rpID, userVerification: "preferred" })
  return { ceremonyId: startCeremony(ctx, "login", options.challenge, null), options }
}

export async function passkeyLogin(ctx: Ctx, input: { ceremonyId: string; response: AuthenticationResponseJSON } & ClientMeta): Promise<string> {
  await consume(ctx.auth.byIp, ipKey(input.address))
  const ceremony = finishCeremony(ctx, input.ceremonyId, "login")
  const passkey = ctx.db.get<PasskeyRow>("SELECT id, user_id, public_key, counter FROM passkeys WHERE id = ?", input.response.id)
  const failed = (message: string) => new ApiError(401, "bad_credentials", message)
  if (!passkey) throw failed("This passkey is not registered for any account.")
  const { rpID, origin } = webauthn(ctx)
  const result = await (
    await import("@simplewebauthn/server")
  )
    .verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: ceremony.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false,
      credential: { id: passkey.id, publicKey: Buffer.from(passkey.public_key, "base64url"), counter: passkey.counter },
    })
    .catch(() => undefined)
  if (!result?.verified) throw failed("This passkey could not be verified.")
  return ctx.db.tx(() => {
    const token = openSession(ctx, passkey.user_id, input)
    const used = ctx.db.run(
      "UPDATE passkeys SET counter = ?, last_use = ? WHERE id = ? AND counter = ?",
      result.authenticationInfo.newCounter,
      nowIso(),
      passkey.id,
      passkey.counter,
    )
    if (!used.changes) throw failed("This passkey could not be verified.")
    return token
  })
}

export function renamePasskey(ctx: Ctx, user: UserRow, id: string, device: string): void {
  const name = device.trim().slice(0, 64)
  if (!name) throw invalid("Give the passkey a name.")
  ctx.db.tx(() => {
    if (!ctx.db.run("UPDATE passkeys SET device = ? WHERE id = ? AND user_id = ?", name, id, user.id).changes) throw notFound("Passkey")
  })
}

const passkeyCount = (ctx: Ctx, userId: string) => ctx.db.get<{ n: number }>("SELECT count(*) AS n FROM passkeys WHERE user_id = ?", userId)!.n

export function removePasskey(ctx: Ctx, user: UserRow, id: string): void {
  ctx.db.tx(() => {
    const live = ctx.db.get<UserRow>("SELECT * FROM users WHERE id = ?", user.id)!
    if (!ctx.db.get("SELECT 1 FROM passkeys WHERE id = ? AND user_id = ?", id, user.id)) throw notFound("Passkey")
    if (!live.password_hash && passkeyCount(ctx, user.id) <= 1) {
      throw conflict("This is your only sign-in method. Set a password or add another passkey first.")
    }
    ctx.db.run("DELETE FROM passkeys WHERE id = ? AND user_id = ?", id, user.id)
  })
}

export async function setPassword(ctx: Ctx, user: UserRow, input: { current?: string; next: string; keepSessionHash: string }): Promise<void> {
  assertPassword(input.next)
  if (user.password_hash) await provePassword(ctx, user, input.current)
  else signedInUser(ctx, user, input.keepSessionHash, true)
  const passwordHash = await hash(input.next)
  ctx.db.tx(() => {
    if (signedInUser(ctx, user, input.keepSessionHash, !user.password_hash).password_hash !== user.password_hash) {
      throw new ApiError(401, "unauthorized", "Your password changed in the meantime. Sign in and try again.")
    }
    ctx.db.run("UPDATE users SET password_hash = ? WHERE id = ?", passwordHash, user.id)
    ctx.db.run("DELETE FROM console_sessions WHERE user_id = ? AND hash != ?", user.id, input.keepSessionHash)
  })
}

export async function removePassword(ctx: Ctx, user: UserRow, input: { current?: string; sessionHash: string }): Promise<void> {
  if (!user.password_hash) throw conflict("You don't have a password.")
  await provePassword(ctx, user, input.current)
  ctx.db.tx(() => {
    if (signedInUser(ctx, user, input.sessionHash, false).password_hash !== user.password_hash)
      throw new ApiError(401, "unauthorized", "Your password changed in the meantime. Sign in and try again.")
    if (!passkeyCount(ctx, user.id)) throw conflict("Add a passkey before removing your password.")
    ctx.db.run("UPDATE users SET password_hash = NULL WHERE id = ?", user.id)
    ctx.db.run("DELETE FROM console_sessions WHERE user_id = ? AND hash != ?", user.id, input.sessionHash)
    ctx.db.after(() => ctx.runtime.closeStreams((s) => s.userId === user.id && s.sessionHash !== input.sessionHash))
  })
}

export async function resetPassword(ctx: Ctx, actor: UserRow | "operator", userId: string): Promise<string> {
  if (actor !== "operator") requireSysAdmin(ctx, actor)
  const password = randomToken(15)
  const passwordHash = await hash(password)
  ctx.db.tx(() => {
    if (actor !== "operator") requireSysAdmin(ctx, actor)
    if (!ctx.db.run("UPDATE users SET password_hash = ? WHERE id = ?", passwordHash, userId).changes) throw notFound("User")
    ctx.db.run("DELETE FROM console_sessions WHERE user_id = ?", userId)
    ctx.db.after(() => {
      ctx.runtime.closeStreams((s) => s.userId === userId)
      ctx.embeddings.forgetPaletteQueries(userId)
    })
  })
  const user = getUser(ctx, userId)
  if (!user) return password
  ctx.auth.passwordResets.set(user.username, (ctx.auth.passwordResets.get(user.username) ?? 0) + 1)
  await ctx.auth.byUsername.delete(user.username)
  return password
}

export function revokeConsoleSession(ctx: Ctx, user: UserRow, id: string): void {
  ctx.db.tx(() => {
    const session = ctx.db.get<{ hash: string }>("SELECT hash FROM console_sessions WHERE user_id = ? AND substr(hash, 1, 16) = ?", user.id, id)
    if (!session) throw notFound("That session")
    ctx.db.run("DELETE FROM console_sessions WHERE hash = ?", session.hash)
    ctx.db.after(() => ctx.runtime.closeStreams((s) => s.sessionHash === session.hash))
  })
}

export function revokeOtherConsoleSessions(ctx: Ctx, user: UserRow, keepSessionHash: string): void {
  ctx.db.tx(() => ctx.db.run("DELETE FROM console_sessions WHERE user_id = ? AND hash != ?", user.id, keepSessionHash))
}
