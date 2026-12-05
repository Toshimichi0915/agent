import { createSign } from "node:crypto"

import type { Platform } from "../shared/model.ts"
import type { Ctx } from "./context.ts"
import { dispatcherFor } from "./core/egress.ts"
import { integrationConfig, type IntegrationRow } from "./core/integrations.ts"
import { ApiError } from "./errors.ts"
import { readCapped, safeFetch } from "./net/http.ts"

const BASES: Record<Platform, string> = { slack: "https://slack.com/api", discord: "https://discord.com/api/v10", github: "https://api.github.com" }
const LABELS: Record<Platform, string> = { slack: "Slack", discord: "Discord", github: "GitHub" }
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const TIMEOUT_MS = 20_000

export type Query = Record<string, string | number | undefined>
type Call = { method?: "GET" | "POST"; query?: Query; body?: unknown }

export class PlatformError extends ApiError {
  constructor(platform: Platform, detail: string) {
    super(502, "platform_error", `${LABELS[platform]}: ${detail}`)
  }
}

async function request<T>(ctx: Ctx, integration: IntegrationRow, authorization: string, path: string, call: Call = {}): Promise<T> {
  const base = integrationConfig(ctx, integration).api_base ?? BASES[integration.platform]
  const url = new URL(base.replace(/\/$/, "") + path)
  for (const [key, value] of Object.entries(call.query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value))
  let status: number
  let text: string
  try {
    const response = await safeFetch(url, {
      dispatcher: dispatcherFor(ctx, { allow: "global" }),
      method: call.method ?? (call.body === undefined ? "GET" : "POST"),
      headers: {
        authorization,
        accept: "application/json",
        "user-agent": "hortus",
        ...(call.body === undefined ? {} : { "content-type": "application/json; charset=utf-8" }),
      },
      body: call.body === undefined ? undefined : JSON.stringify(call.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirects: { max: 0 },
    })
    status = response.status
    text = (await readCapped(response, MAX_RESPONSE_BYTES)).data.toString("utf8")
  } catch (error) {
    throw new PlatformError(integration.platform, error instanceof Error ? error.message : "the request failed")
  }
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = undefined
  }
  if (status < 200 || status >= 300 || parsed === undefined) {
    const message = typeof (parsed as { message?: unknown } | null)?.message === "string" ? `: ${(parsed as { message: string }).message}` : ""
    throw new PlatformError(integration.platform, `the API answered ${status}${message}`)
  }
  return parsed as T
}

export async function slack<T>(ctx: Ctx, integration: IntegrationRow, method: string, call: Call = {}): Promise<T> {
  const { bot_token } = integrationConfig(ctx, integration)
  const result = await request<{ ok: boolean; error?: string } & T>(ctx, integration, `Bearer ${bot_token}`, `/${method}`, call)
  if (!result.ok) throw new PlatformError("slack", `${method} failed (${result.error ?? "unknown error"})`)
  return result
}

export function discord<T>(ctx: Ctx, integration: IntegrationRow, path: string, call: Call = {}): Promise<T> {
  return request<T>(ctx, integration, `Bot ${integrationConfig(ctx, integration).bot_token}`, path, call)
}

function appJwt(appId: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000)
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: appId })}`
  try {
    return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url")}`
  } catch {
    throw new PlatformError("github", "the App private key is not a valid PEM key")
  }
}

export function githubApp<T>(ctx: Ctx, integration: IntegrationRow, path: string, call: Call = {}): Promise<T> {
  const { app_id, private_key } = integrationConfig(ctx, integration)
  return request<T>(ctx, integration, `Bearer ${appJwt(app_id!, private_key!)}`, path, call)
}

async function installationToken(ctx: Ctx, integration: IntegrationRow, repo: string): Promise<string> {
  const key = `${integration.id}:${integration.updated}:${repo}`
  const cached = ctx.runtime.platformTokens.get(key)
  if (cached && cached.expires > Date.now() + 60_000) return cached.token
  const installation = await githubApp<{ id: number }>(ctx, integration, `/repos/${repo}/installation`)
  const granted = await githubApp<{ token: string; expires_at: string }>(ctx, integration, `/app/installations/${installation.id}/access_tokens`, {
    method: "POST",
  })
  ctx.runtime.platformTokens.set(key, { token: granted.token, expires: Date.parse(granted.expires_at) })
  return granted.token
}

export async function github<T>(ctx: Ctx, integration: IntegrationRow, repo: string, path: string, call: Call = {}): Promise<T> {
  return request<T>(ctx, integration, `Bearer ${await installationToken(ctx, integration, repo)}`, `/repos/${repo}${path}`, call)
}

export async function cached(ctx: Ctx, integration: IntegrationRow, name: string, load: () => Promise<string>): Promise<string> {
  const key = `${integration.id}:${integration.updated}:${name}`
  const hit = ctx.runtime.platformNames.get(key)
  if (hit !== undefined) return hit
  const value = await load()
  ctx.runtime.platformNames.set(key, value)
  return value
}

export const slackBotId = (ctx: Ctx, integration: IntegrationRow) =>
  cached(ctx, integration, "bot", async () => (await slack<{ user_id: string }>(ctx, integration, "auth.test")).user_id)
export const discordBotId = (ctx: Ctx, integration: IntegrationRow) =>
  cached(ctx, integration, "bot", async () => (await discord<{ id: string }>(ctx, integration, "/users/@me")).id)
export const githubAppSlug = (ctx: Ctx, integration: IntegrationRow) =>
  cached(ctx, integration, "bot", async () => (await githubApp<{ slug: string }>(ctx, integration, "/app")).slug)

export async function directMessage(ctx: Ctx, integration: IntegrationRow, externalUserId: string, text: string): Promise<void> {
  if (integration.platform === "slack") {
    const opened = await slack<{ channel: { id: string } }>(ctx, integration, "conversations.open", { body: { users: externalUserId } })
    await slack(ctx, integration, "chat.postMessage", { body: { channel: opened.channel.id, text, unfurl_links: false } })
  } else if (integration.platform === "discord") {
    const channel = await discord<{ id: string }>(ctx, integration, "/users/@me/channels", { body: { recipient_id: externalUserId } })
    await discord(ctx, integration, `/channels/${channel.id}/messages`, { body: { content: text, allowed_mentions: { parse: [] } } })
  } else {
    throw new PlatformError("github", "direct messages are not supported")
  }
}
