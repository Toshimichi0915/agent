import Anthropic from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { fetch } from "undici"

import {
  DEFAULT_BASE_URL,
  defaultApiForProvider,
  effectiveBaseUrl,
  isEmbeddingProvider,
  isSearchProvider,
  isValidProviderName,
  LLM_ROLE_LABELS,
  MAX_MODEL_PRICE,
  parseBaseUrl,
  roundUsd,
  type LlmApi,
  type ModelPrice,
} from "../../shared/llm.ts"
import type { ProviderInfo, ProviderModelOption } from "../../shared/model.ts"
import { keyIsOptional, WEB_SERVICES, webServiceOf } from "../../shared/search.ts"
import type { Ctx } from "../context.ts"
import { requireSysAdmin } from "../core/acl.ts"
import { nowIso, openJson, sealJson } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import { readCapped } from "../net/http.ts"
import { callAnthropic } from "./anthropic.ts"
import { loadModelCatalog, lookupCatalogModel } from "./catalog.ts"
import { callOpenAiChat } from "./openai-chat.ts"
import { callOpenAiResponses } from "./openai-responses.ts"
import { modelsFor, providerUses } from "./presets.ts"
import { configPrice, REDIRECT_STATUSES, type Llm, type ModelConfig, type ProviderConfig } from "./types.ts"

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
  if (!settings.usd_per_mtok) {
    throw new ApiError(
      500,
      "unknown_model_price",
      `No price is configured for model "${settings.model}". Set input and output prices under Settings → Admin → AI & models, or add usd_per_mtok in hortusd.json so budgets can be enforced.`,
    )
  }
  return configPrice(settings.usd_per_mtok)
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
      `Invalid provider name "${name}". Use 1–64 lowercase letters, digits, - or _, a web search service such as "search:brave", or an embedding key such as "embedding:openai".`,
    )
  }
  const search = isSearchProvider(name)
  const embedding = isEmbeddingProvider(name)
  const service = search ? WEB_SERVICES[webServiceOf(name)!] : null
  if ((search || embedding) && input.api) throw invalid(`${embedding ? "Embedding" : "Web search"} providers don't take an LLM API format.`)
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
  if (embedding && parsedBase) throw invalid("Embedding provider keys don't use a base URL; configure data_source_search.embedding.endpoint in hortusd.json.")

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
    const existingApi = search || embedding ? undefined : (existing?.api ?? defaultApiForProvider(name) ?? undefined)
    const api = search || embedding ? undefined : (input.api ?? existing?.api ?? defaultApiForProvider(name) ?? undefined)
    if (!search && !embedding && !api) throw invalid('Choose an API format for this provider: "anthropic", "openai_chat", or "openai_responses".')
    const baseUrl = baseProvided ? parsedBase : existing?.baseUrl
    if (service?.baseUrl === "required" && !baseUrl) throw invalid(`${service.label} runs on your own server. Enter its base URL.`)
    const endpointMoved =
      search || embedding
        ? (baseUrl ?? "") !== (existing?.baseUrl ?? "")
        : !!existing && (!existingApi || effectiveBaseUrl(api!, baseUrl) !== effectiveBaseUrl(existingApi, existing.baseUrl))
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
    ctx.db.after(() => ctx.embeddings.wake({ clearBreaker: true }))
  })
}

export function deleteProvider(ctx: Ctx, actor: UserRow, rawName: string): void {
  const name = rawName.trim()
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    if (!ctx.db.get("SELECT 1 FROM llm_providers WHERE name = ?", name)) throw notFound("Provider")
    const blockers = providerUses(ctx, name)
    if (blockers.length) throw conflict(`This provider is still used by ${blockers.join(", ")}. Switch those roles to another provider first.`, { blockers })
    ctx.db.run("DELETE FROM llm_providers WHERE name = ?", name)
    ctx.db.after(() => ctx.embeddings.wake({ clearBreaker: true }))
  })
}

export function listProviders(ctx: Ctx): ProviderInfo[] {
  return ctx.db
    .all<{ name: string; encrypted_config: Buffer; updated: string }>("SELECT name, encrypted_config, updated FROM llm_providers ORDER BY name")
    .map((row) => {
      const config = openJson<ProviderConfig>(ctx.key, row.encrypted_config)
      const search = isSearchProvider(row.name)
      const embedding = isEmbeddingProvider(row.name)
      const id = webServiceOf(row.name)
      const service = id ? WEB_SERVICES[id] : null
      return {
        name: row.name,
        kind: search ? "search" : embedding ? "embedding" : "llm",
        api: search || embedding ? null : (config.api ?? defaultApiForProvider(row.name) ?? null),
        baseUrl: config.baseUrl ?? null,
        hasKey: !!config.apiKey,
        readPages: !!config.readPages || (!!service && !service.searches),
        options: config.options ?? {},
        updated: row.updated,
      }
    })
}

function parsePerTokenPrice(raw: unknown): number | null {
  if (typeof raw === "string" && !raw.trim()) return null
  if (typeof raw !== "string" && typeof raw !== "number") return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return null
  const perMtok = roundUsd(n * 1_000_000)
  return perMtok <= MAX_MODEL_PRICE ? perMtok : null
}

function parseXaiPrice(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null
  const perMtok = roundUsd(raw / 10_000)
  return perMtok <= MAX_MODEL_PRICE ? perMtok : null
}

function buildModelPrice(input: number | null, output: number | null, cacheRead: number | null, cacheWrite: number | null): ModelPrice | null {
  if (input === null || output === null) return null
  return {
    input,
    output,
    ...(cacheRead !== null ? { cacheRead } : {}),
    ...(cacheWrite !== null ? { cacheWrite } : {}),
  }
}

function parseContextTokens(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 && raw <= 10_000_000 ? raw : undefined
}

function extractRemotePrice(entry: Record<string, unknown>): ModelPrice | null {
  const pricing = entry.pricing
  if (pricing && typeof pricing === "object" && !Array.isArray(pricing)) {
    const p = pricing as Record<string, unknown>
    for (const [inKey, outKey] of [
      ["prompt", "completion"],
      ["input", "output"],
    ] as const) {
      if (typeof p[inKey] === "string" && typeof p[outKey] === "string") {
        const parsed = buildModelPrice(
          parsePerTokenPrice(p[inKey]),
          parsePerTokenPrice(p[outKey]),
          parsePerTokenPrice(p.input_cache_read),
          parsePerTokenPrice(p.input_cache_write),
        )
        if (parsed) return parsed
      }
    }
  } else if (Array.isArray(pricing)) {
    const baseTiers = pricing.filter(
      (tier): tier is Record<string, unknown> =>
        !!tier &&
        typeof tier === "object" &&
        !Array.isArray(tier) &&
        ((tier as Record<string, unknown>).prompt_tokens_threshold === 0 || (tier as Record<string, unknown>).prompt_tokens_threshold == null),
    )
    for (const tier of baseTiers) {
      const tiered = buildModelPrice(
        parsePerTokenPrice(tier.input_price),
        parsePerTokenPrice(tier.output_price),
        parsePerTokenPrice(tier.cached_price),
        parsePerTokenPrice(tier.caching_5m_price) ?? parsePerTokenPrice(tier.caching_price),
      )
      if (tiered) return tiered
    }
  }
  return buildModelPrice(
    parseXaiPrice(entry.prompt_text_token_price),
    parseXaiPrice(entry.completion_text_token_price),
    parseXaiPrice(entry.cached_prompt_text_token_price),
    null,
  )
}

export async function listProviderModels(ctx: Ctx, actor: UserRow, rawName: string, signal?: AbortSignal): Promise<ProviderModelOption[]> {
  requireSysAdmin(ctx, actor)
  const name = rawName.trim()
  if (isSearchProvider(name) || isEmbeddingProvider(name)) throw notFound("Provider")
  const row = ctx.db.get<{ encrypted_config: Buffer }>("SELECT encrypted_config FROM llm_providers WHERE name = ?", name)
  if (!row) throw notFound("Provider")
  const config = openJson<ProviderConfig>(ctx.key, row.encrypted_config)
  const api = config.api ?? defaultApiForProvider(name)
  if (!api) throw invalid(`Provider "${name}" has no API format configured. Edit it and choose an API format first.`)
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
  let truncated: boolean
  try {
    ;({ data, truncated } = await readCapped(response, MAX_MODELS_BYTES))
  } catch (error) {
    if (signal?.aborted) throw error
    throw new ApiError(502, "provider_unreachable", `Could not read the model list from "${name}". Try again in a moment.`)
  }
  if (truncated) {
    throw new ApiError(502, "provider_models_invalid", `The model list from "${name}" was too large to read.`)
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
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    if (typeof entry.id !== "string") continue
    const id = entry.id.trim()
    if (!id || id.length > 200) continue
    const option: ProviderModelOption = { id }
    const contextTokens =
      parseContextTokens(entry.context_length) ??
      parseContextTokens(entry.context_window) ??
      parseContextTokens(entry.max_input_tokens) ??
      parseContextTokens(entry.inputTokenLimit)
    if (contextTokens !== undefined) option.contextTokens = contextTokens
    const usdPerMtok = extractRemotePrice(entry)
    if (usdPerMtok) {
      option.usdPerMtok = usdPerMtok
      option.priceSource = "provider"
    }
    byId.set(id, option)
  }
  const list = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
  if (list.some((option) => !option.usdPerMtok || option.contextTokens === undefined)) {
    const catalog = await loadModelCatalog(ctx, signal)
    if (catalog) {
      for (const option of list) {
        const found = lookupCatalogModel(catalog, { name, api, baseUrl: config.baseUrl }, option.id)
        if (!found) continue
        if (option.contextTokens === undefined && found.contextTokens !== undefined) option.contextTokens = found.contextTokens
        if (!option.usdPerMtok && found.usdPerMtok) {
          option.usdPerMtok = found.usdPerMtok
          option.priceSource = "catalog"
        }
      }
    }
  }
  return list
}

export function createLlm(ctx: Ctx): Llm {
  return async (call) => {
    const models = modelsFor(ctx, call.workspaceId)
    const settings = models[call.role] ?? (call.role === "subagent_fast" ? models.agent : null)
    if (!settings) {
      throw new ApiError(
        503,
        "model_unconfigured",
        `No model is configured for "${LLM_ROLE_LABELS[call.role]}". Configure it under Settings → Admin → AI & models.`,
      )
    }
    const price = priceFor(settings)
    const row = ctx.db.get<{ encrypted_config: Buffer }>("SELECT encrypted_config FROM llm_providers WHERE name = ?", settings.provider)
    if (isSearchProvider(settings.provider) || isEmbeddingProvider(settings.provider) || !row) {
      throw new ApiError(
        503,
        "provider_missing",
        `No API key is configured for "${settings.provider}". Run "hortus provider set ${settings.provider}" or add it under Settings → Admin → AI & models.`,
      )
    }
    const provider = openJson<ProviderConfig>(ctx.key, row.encrypted_config)
    const api = provider.api ?? defaultApiForProvider(settings.provider)
    if (!api) {
      throw new ApiError(
        503,
        "provider_missing_api",
        `Provider "${settings.provider}" has no API format configured. Edit it under Settings → Admin → AI & models.`,
      )
    }
    if (api === "anthropic") return callAnthropic(provider, settings, price, call)
    if (api === "openai_chat") return callOpenAiChat(provider, settings, price, call)
    return callOpenAiResponses(provider, settings, price, call)
  }
}
