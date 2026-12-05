import Anthropic from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { fetch } from "undici"
import type { z } from "zod"

import type { modelRoleBody } from "../../shared/api.ts"
import {
  DEFAULT_BASE_URL,
  defaultApiForProvider,
  effectiveBaseUrl,
  isSearchProvider,
  isValidLlmProviderName,
  isValidProviderName,
  knownModelPrice,
  LLM_ROLE_LABELS,
  LLM_ROLES,
  parseBaseUrl,
  type LlmApi,
  type LlmRole,
  type ModelPrice,
} from "../../shared/llm.ts"
import type { ModelSettings, ProviderInfo, ProviderModelOption } from "../../shared/model.ts"
import { keyIsOptional, WEB_SERVICES, webServiceOf } from "../../shared/search.ts"
import { saveConfig } from "../config.ts"
import type { Ctx } from "../context.ts"
import { requireSysAdmin } from "../core/acl.ts"
import { nowIso, openJson, sealJson } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import { readCapped } from "../net/http.ts"
import { callAnthropic } from "./anthropic.ts"
import { callOpenAiChat } from "./openai-chat.ts"
import { callOpenAiResponses } from "./openai-responses.ts"
import { REDIRECT_STATUSES, type Llm, type ModelConfig, type ProviderConfig } from "./types.ts"

export type {
  Llm,
  LlmApi,
  LlmBlock,
  LlmCall,
  LlmImageBlock,
  LlmImageMediaType,
  LlmMessage,
  LlmOpaqueBlock,
  LlmReply,
  LlmRole,
  LlmStopReason,
  LlmTextBlock,
  LlmTool,
  LlmToolChoice,
  LlmToolResultBlock,
  LlmToolUseBlock,
  ModelPrice,
  ProviderConfig,
} from "./types.ts"

const MAX_MODELS_BYTES = 8 * 1024 * 1024
const MODELS_TIMEOUT_MS = 10_000
const PRINTABLE_ASCII = /^[\u0020-\u007e]+$/

function apiErrorMessage(error: { error?: unknown; message: string }): string {
  const payload = error.error as { error?: { message?: unknown }; message?: unknown } | undefined
  if (typeof payload?.error?.message === "string" && payload.error.message.trim()) return payload.error.message
  if (typeof payload?.message === "string" && payload.message.trim()) return payload.message
  return error.message
}

export function failureText(error: unknown): string {
  if (error instanceof Anthropic.APIConnectionError || error instanceof OpenAI.APIConnectionError) {
    return "the AI provider could not be reached. Try again in a minute."
  }
  if (error instanceof Anthropic.APIError || error instanceof OpenAI.APIError) {
    const status = error.status as number | undefined
    if (status === 401 || status === 403) return "the AI provider refused hortus's API key. Ask a System Admin to check it."
    if (status === 429) return "the AI provider is limiting requests right now. Try again in a minute."
    if (status !== undefined && status >= 500) return "the AI provider is overloaded or unavailable right now. Try again in a minute."
    return apiErrorMessage(error)
  }
  return error instanceof Error ? error.message : String(error)
}

export function priceFor(settings: ModelConfig): ModelPrice {
  const price = settings.usd_per_mtok ?? knownModelPrice(settings.model)
  if (!price) {
    throw new ApiError(
      500,
      "unknown_model_price",
      `No price is known for model "${settings.model}". Set input and output prices under Settings → Admin → AI & models, or add usd_per_mtok in hortusd.json so budgets can be enforced.`,
    )
  }
  return price
}

export function setProvider(
  ctx: Ctx,
  rawName: string,
  input: { api?: LlmApi; apiKey?: string | null; baseUrl?: string | null; readPages?: boolean; options?: Record<string, string>; clearKey?: boolean },
  opts: { actor?: UserRow; createOnly?: boolean } = {},
): void {
  if (opts.actor) requireSysAdmin(ctx, opts.actor)
  const name = rawName.trim()
  if (!isValidProviderName(name)) {
    throw invalid(
      `Invalid provider name "${name}". Use 1–64 lowercase letters, digits, - or _, or a web search service such as "search:brave" (see "hortus provider set --help").`,
    )
  }
  const search = isSearchProvider(name)
  const service = search ? WEB_SERVICES[webServiceOf(name)!] : null
  if (search && input.api) throw invalid("Web search services don't take an LLM API format.")
  if (!search && input.readPages !== undefined) throw invalid("Only web search services can read pages.")
  if (service && input.readPages && !service.canReadPages) throw invalid(`${service.label} can't read pages for hortus. Turn off page reading for it.`)
  for (const [id, value] of Object.entries(input.options ?? {})) {
    const option = service?.options?.find((known) => known.id === id)
    if (!option)
      throw invalid(
        `${service?.label ?? "This provider"} has no setting named "${id}".${service?.options ? ` Its settings are ${service.options.map((known) => known.id).join(", ")}.` : ""}`,
      )
    if (value && !PRINTABLE_ASCII.test(value)) throw invalid(`${option.label} contains unsupported characters. Use only plain letters, digits and punctuation.`)
    if (value && option.choices && !option.choices.includes(value)) throw invalid(`${option.label} must be one of ${option.choices.join(", ")}.`)
  }

  let parsedBase: string | undefined
  const baseProvided = input.baseUrl !== undefined
  if (typeof input.baseUrl === "string") {
    const check = parseBaseUrl(input.baseUrl)
    if (!check.ok) throw invalid(check.error)
    parsedBase = check.value
  }
  if (service?.baseUrl === "none" && parsedBase) throw invalid(`${service.label} always uses its own endpoint. Leave the base URL empty.`)

  const entered = input.apiKey?.trim() ?? ""
  if (entered && service?.key === "none") throw invalid(`${service.label} doesn't use an API key. Leave it empty.`)
  if (input.clearKey && entered) throw invalid("Either enter a new API key or remove the stored one, not both.")
  if (entered && !PRINTABLE_ASCII.test(entered)) {
    throw invalid("The API key contains unsupported characters. Check for line breaks or special symbols.")
  }

  ctx.db.tx(() => {
    if (opts.actor) requireSysAdmin(ctx, opts.actor)
    const row = ctx.db.get<{ encrypted_config: Buffer }>("SELECT encrypted_config FROM llm_providers WHERE name = ?", name)
    if (opts.createOnly && row) throw conflict(`A provider named "${name}" already exists. Edit it instead.`)
    const existing = row ? openJson<ProviderConfig>(ctx.key, row.encrypted_config) : undefined
    const existingApi = search ? undefined : (existing?.api ?? defaultApiForProvider(name) ?? "anthropic")
    const api = search ? undefined : (input.api ?? existing?.api ?? defaultApiForProvider(name) ?? undefined)
    if (!search && !api) throw invalid('Choose an API format for this provider: "anthropic", "openai_chat", or "openai_responses".')
    const baseUrl = baseProvided ? parsedBase : existing?.baseUrl
    if (service?.baseUrl === "required" && !baseUrl) throw invalid(`${service.label} runs on your own server. Enter its base URL.`)
    const endpointMoved = search
      ? (baseUrl ?? "") !== (existing?.baseUrl ?? "")
      : effectiveBaseUrl(api!, baseUrl) !== effectiveBaseUrl(existingApi!, existing?.baseUrl)
    const keyOptional = !!service && keyIsOptional(service, baseUrl)
    if (input.clearKey && !keyOptional)
      throw invalid(`${service?.label ?? "This provider"} needs an API key, so the stored one can't be removed. Enter a new key instead.`)
    const kept = endpointMoved || input.clearKey ? "" : (existing?.apiKey ?? "")
    if (!entered) {
      if (existing?.apiKey && endpointMoved && !keyOptional) throw invalid("Re-enter the API key: the endpoint now points at a different server.")
      if (!kept && !keyOptional) throw invalid("The API key can't be empty.")
    }
    const options = Object.fromEntries(Object.entries({ ...existing?.options, ...input.options }).filter(([, value]) => value))
    const missing = service?.options?.find((option) => option.required && !options[option.id])
    if (missing) throw invalid(`Enter the ${missing.label} for ${service!.label}.`)
    if (service?.searchesOnlyWithKey && !(entered || kept) && !(input.readPages ?? existing?.readPages)) {
      throw invalid(`Without an API key, ${service.label} only reads pages. Turn on page reading or enter an API key.`)
    }
    const stored: ProviderConfig = {
      ...(api ? { api } : {}),
      apiKey: entered || kept,
      ...(baseUrl ? { baseUrl } : {}),
      ...((input.readPages ?? existing?.readPages) ? { readPages: true } : {}),
      ...(Object.keys(options).length ? { options } : {}),
    }
    ctx.db.run(
      "INSERT INTO llm_providers (name, encrypted_config, updated) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET encrypted_config = excluded.encrypted_config, updated = excluded.updated",
      name,
      sealJson(ctx.key, stored),
      nowIso(),
    )
  })
}

export function deleteProvider(ctx: Ctx, actor: UserRow, rawName: string): void {
  const name = rawName.trim()
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    if (!ctx.db.get("SELECT 1 FROM llm_providers WHERE name = ?", name)) throw notFound("Provider")
    const blockers = LLM_ROLES.filter((role) => ctx.config.models[role].provider === name).map((role) => LLM_ROLE_LABELS[role])
    if (blockers.length) throw conflict(`This provider is still used by ${blockers.join(", ")}. Switch those roles to another provider first.`, { blockers })
    ctx.db.run("DELETE FROM llm_providers WHERE name = ?", name)
  })
}

export function listProviders(ctx: Ctx): ProviderInfo[] {
  return ctx.db
    .all<{ name: string; encrypted_config: Buffer; updated: string }>("SELECT name, encrypted_config, updated FROM llm_providers ORDER BY name")
    .map((row) => {
      const config = openJson<ProviderConfig>(ctx.key, row.encrypted_config)
      const search = isSearchProvider(row.name)
      const id = webServiceOf(row.name)
      const service = id ? WEB_SERVICES[id] : null
      return {
        name: row.name,
        kind: search ? "search" : "llm",
        api: search ? null : (config.api ?? defaultApiForProvider(row.name) ?? "anthropic"),
        baseUrl: config.baseUrl ?? null,
        hasKey: !!config.apiKey,
        readPages: !!config.readPages || (!!service && !service.searches),
        options: config.options ?? {},
        updated: row.updated,
      }
    })
}

export function modelsView(ctx: Ctx): Record<LlmRole, ModelSettings> {
  const view = {} as Record<LlmRole, ModelSettings>
  for (const role of LLM_ROLES) {
    const m = ctx.config.models[role]
    view[role] = {
      provider: m.provider,
      model: m.model,
      effort: m.effort ?? null,
      reasoning: m.reasoning ?? null,
      maxTokens: m.max_tokens ?? null,
      contextTokens: m.context_tokens ?? null,
      usdPerMtok: m.usd_per_mtok ? { input: m.usd_per_mtok.input, output: m.usd_per_mtok.output } : null,
    }
  }
  return view
}

export function updateModelRole(ctx: Ctx, actor: UserRow, rawRole: string, entry: z.output<typeof modelRoleBody>): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    if (!(LLM_ROLES as readonly string[]).includes(rawRole)) throw notFound("Model role")
    const role = rawRole as LlmRole
    if (!isValidLlmProviderName(entry.provider)) throw invalid(`"${entry.provider}" is not a valid model provider name.`)
    const hasProvider = !!ctx.db.get("SELECT 1 FROM llm_providers WHERE name = ?", entry.provider)
    if (!hasProvider && entry.provider !== ctx.config.models[role].provider) {
      throw invalid(`Provider "${entry.provider}" has no API key configured. Add it first.`)
    }
    if (!entry.usdPerMtok && !knownModelPrice(entry.model)) {
      throw invalid(`No built-in price is known for "${entry.model}". Enter input and output prices per million tokens so budgets can be enforced.`)
    }
    const cfg: ModelConfig = { provider: entry.provider, model: entry.model }
    if (entry.effort) cfg.effort = entry.effort
    if (entry.reasoning !== undefined && entry.reasoning !== null) cfg.reasoning = entry.reasoning
    if (entry.maxTokens) cfg.max_tokens = entry.maxTokens
    if (entry.contextTokens) cfg.context_tokens = entry.contextTokens
    if (entry.usdPerMtok) cfg.usd_per_mtok = { input: entry.usdPerMtok.input, output: entry.usdPerMtok.output }
    const next = { ...ctx.config.models, [role]: cfg }
    saveConfig(ctx.paths, { ...ctx.config, models: next })
    ctx.config.models = next
  })
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function parsePerTokenPrice(raw: unknown): number | null {
  if (typeof raw === "string" && !raw.trim()) return null
  if (typeof raw !== "string" && typeof raw !== "number") return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return null
  const perMtok = roundUsd(n * 1_000_000)
  return perMtok <= 10_000 ? perMtok : null
}

export async function listProviderModels(ctx: Ctx, actor: UserRow, rawName: string, signal?: AbortSignal): Promise<ProviderModelOption[]> {
  requireSysAdmin(ctx, actor)
  const name = rawName.trim()
  if (isSearchProvider(name)) throw notFound("Provider")
  const row = ctx.db.get<{ encrypted_config: Buffer }>("SELECT encrypted_config FROM llm_providers WHERE name = ?", name)
  if (!row) throw notFound("Provider")
  const config = openJson<ProviderConfig>(ctx.key, row.encrypted_config)
  const api = config.api ?? defaultApiForProvider(name) ?? "anthropic"
  const base = (config.baseUrl ?? DEFAULT_BASE_URL[api]).replace(/\/+$/, "")
  const url = api === "anthropic" ? `${base.endsWith("/v1") ? base : `${base}/v1`}/models?limit=100` : `${base}/models`
  const headers: Record<string, string> =
    api === "anthropic"
      ? { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01", accept: "application/json" }
      : { authorization: `Bearer ${config.apiKey}`, accept: "application/json" }
  const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(MODELS_TIMEOUT_MS)]) : AbortSignal.timeout(MODELS_TIMEOUT_MS)

  let response: Awaited<ReturnType<typeof fetch>>
  try {
    response = await fetch(url, { method: "GET", headers, redirect: "manual", signal: deadline })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new ApiError(502, "provider_unreachable", `Could not reach "${name}" to list models. Check the base URL and network access.`)
  }
  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel()
    throw new ApiError(502, "provider_redirect", `The provider "${name}" returned a redirect when listing models, which is not allowed.`)
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel()
    throw new ApiError(502, "provider_auth_failed", `The provider "${name}" refused this API key.`)
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new ApiError(502, "provider_models_failed", `The provider "${name}" answered HTTP ${response.status} when listing models.`)
  }
  let data: Buffer
  try {
    ;({ data } = await readCapped(response, MAX_MODELS_BYTES))
  } catch (error) {
    if (signal?.aborted) throw error
    throw new ApiError(502, "provider_unreachable", `Could not read the model list from "${name}". Try again in a moment.`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(data.toString("utf8"))
  } catch {
    throw new ApiError(502, "provider_models_invalid", `The provider "${name}" did not return a valid model list.`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as { data?: unknown }).data)) {
    throw new ApiError(502, "provider_models_invalid", `The provider "${name}" did not return a valid model list.`)
  }

  const byId = new Map<string, ProviderModelOption>()
  for (const item of (parsed as { data: unknown[] }).data) {
    if (!item || typeof item !== "object") continue
    const entry = item as { id?: unknown; context_length?: unknown; pricing?: { prompt?: unknown; completion?: unknown } }
    if (typeof entry.id !== "string") continue
    const id = entry.id.trim()
    if (!id || id.length > 200) continue
    const option: ProviderModelOption = { id }
    if (typeof entry.context_length === "number" && Number.isInteger(entry.context_length) && entry.context_length > 0 && entry.context_length <= 10_000_000) {
      option.contextTokens = entry.context_length
    }
    const input = parsePerTokenPrice(entry.pricing?.prompt)
    const output = parsePerTokenPrice(entry.pricing?.completion)
    if (input !== null && output !== null) option.usdPerMtok = { input, output }
    byId.set(id, option)
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}

export function createLlm(ctx: Ctx): Llm {
  return async (call) => {
    const settings = ctx.config.models[call.role]
    const price = priceFor(settings)
    const row = ctx.db.get<{ encrypted_config: Buffer }>("SELECT encrypted_config FROM llm_providers WHERE name = ?", settings.provider)
    if (isSearchProvider(settings.provider) || !row) {
      throw new ApiError(
        503,
        "provider_missing",
        `No API key is configured for "${settings.provider}". Run "hortus provider set ${settings.provider}" or add it under Settings → Admin → AI & models.`,
      )
    }
    const provider = openJson<ProviderConfig>(ctx.key, row.encrypted_config)
    const api = provider.api ?? defaultApiForProvider(settings.provider) ?? "anthropic"
    if (api === "anthropic") return callAnthropic(provider, settings, price, call)
    if (api === "openai_chat") return callOpenAiChat(provider, settings, price, call)
    return callOpenAiResponses(provider, settings, price, call)
  }
}
