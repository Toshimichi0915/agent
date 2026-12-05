import { fetch } from "undici"

import { effectiveBaseUrl, MAX_MODEL_PRICE, roundUsd, type LlmApi, type ModelPrice } from "../../shared/llm.ts"
import type { Ctx } from "../context.ts"
import { readCapped } from "../net/http.ts"
import { REDIRECT_STATUSES } from "./types.ts"

export const DEFAULT_MODEL_CATALOG_URL = "https://models.dev/api.json"

const CATALOG_TTL_MS = 60 * 60_000
const CATALOG_FAILURE_TTL_MS = 60_000
const CATALOG_TIMEOUT_MS = 5_000
const MAX_CATALOG_BYTES = 16 * 1024 * 1024

const KNOWN_HOST_PROVIDERS = new Map<string, string>([
  ["api.openai.com", "openai"],
  ["api.anthropic.com", "anthropic"],
  ["generativelanguage.googleapis.com", "google"],
])

const AGGREGATOR_PROVIDERS = new Set([
  "openrouter",
  "vercel",
  "azure",
  "amazon-bedrock",
  "google-vertex",
  "google-vertex-anthropic",
  "cloudflare-ai-gateway",
  "helicone",
  "litellm",
  "requesty",
  "github-models",
  "github-copilot",
])

const MODEL_FAMILIES: readonly [RegExp, string][] = [
  [/^(?:gpt-|o[134](?:-|$)|chatgpt-)/i, "openai"],
  [/^claude-/i, "anthropic"],
  [/^gemini-/i, "google"],
  [/^deepseek-/i, "deepseek"],
  [/^qwen/i, "alibaba"],
  [/^glm-/i, "zai"],
  [/^grok-/i, "xai"],
  [/^kimi-/i, "moonshotai"],
  [/^minimax-/i, "minimax"],
  [/^(?:mistral-|codestral|pixtral|ministral|devstral|magistral)/i, "mistral"],
]

export type CatalogModel = { contextTokens?: number; usdPerMtok?: ModelPrice }

type CatalogProvider = {
  id: string
  url: string | null
  host: string | null
  isCodingPlan: boolean
  isAggregator: boolean
  models: Map<string, CatalogModel>
  lower: Map<string, CatalogModel>
}

export type ModelCatalog = {
  providers: Map<string, CatalogProvider>
  byBaseUrl: Map<string, CatalogProvider[]>
  byHost: Map<string, CatalogProvider[]>
}

export type ModelCatalogCache = {
  url: string
  at: number
  ok: boolean
  value: ModelCatalog | null
  pending?: Promise<ModelCatalog | null>
}

function parsePriceValue(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null
  const rounded = roundUsd(raw)
  return rounded <= MAX_MODEL_PRICE ? rounded : null
}

function parseContextLimit(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 && raw <= 10_000_000 ? raw : undefined
}

function normalizeHttpUrl(rawUrl: unknown): { host: string; full: string } | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname.replace(/\/+$/, "")
    return { host, full: `${parsed.origin.toLowerCase()}${path}` }
  } catch {
    return null
  }
}

function familyOf(modelId: string): string | null {
  const bare = modelId.replace(/^models\//i, "")
  for (const [pattern, family] of MODEL_FAMILIES) {
    if (pattern.test(bare)) return family
  }
  return null
}

export function parseModelCatalog(raw: unknown): ModelCatalog | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const providers = new Map<string, CatalogProvider>()
  const byBaseUrl = new Map<string, CatalogProvider[]>()
  const byHost = new Map<string, CatalogProvider[]>()

  for (const [providerKey, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    const rawModels = obj.models
    if (!rawModels || typeof rawModels !== "object" || Array.isArray(rawModels)) continue
    const id = providerKey.trim().toLowerCase()
    if (!id) continue
    const models = new Map<string, CatalogModel>()
    const lower = new Map<string, CatalogModel>()
    const families = new Set<string>()
    let hasVendorSlash = false

    for (const [modelKey, rawModel] of Object.entries(rawModels as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) continue
      const m = rawModel as Record<string, unknown>
      const cost = m.cost && typeof m.cost === "object" && !Array.isArray(m.cost) ? (m.cost as Record<string, unknown>) : null
      const limit = m.limit && typeof m.limit === "object" && !Array.isArray(m.limit) ? (m.limit as Record<string, unknown>) : null

      let usdPerMtok: ModelPrice | undefined
      if (cost) {
        const input = parsePriceValue(cost.input)
        const output = parsePriceValue(cost.output)
        if (input !== null && output !== null) {
          const cacheRead = parsePriceValue(cost.cache_read)
          const cacheWrite = parsePriceValue(cost.cache_write)
          usdPerMtok = {
            input,
            output,
            ...(cacheRead !== null ? { cacheRead } : {}),
            ...(cacheWrite !== null ? { cacheWrite } : {}),
          }
        }
      }
      const contextTokens = parseContextLimit(limit?.context) ?? parseContextLimit(limit?.input) ?? parseContextLimit(m.context_window)
      if (!usdPerMtok && contextTokens === undefined) continue

      const parsed: CatalogModel = {
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(usdPerMtok ? { usdPerMtok } : {}),
      }
      const keys = new Set<string>([modelKey.trim()])
      if (typeof m.id === "string" && m.id.trim()) keys.add(m.id.trim())
      for (const k of keys) {
        if (!k) continue
        models.set(k, parsed)
        lower.set(k.toLowerCase(), parsed)
        const bare = k.replace(/^models\//i, "")
        if (bare.includes("/")) hasVendorSlash = true
        const fam = familyOf(bare)
        if (fam) families.add(fam)
      }
    }
    if (!models.size) continue
    const endpoint = normalizeHttpUrl(obj.api) ?? normalizeHttpUrl(obj.base_url)
    const isCodingPlan = /(?:^|-)coding-plan$/i.test(id)
    const isAggregator = AGGREGATOR_PROVIDERS.has(id) || hasVendorSlash || families.size >= 2
    const provider: CatalogProvider = {
      id,
      url: endpoint?.full ?? null,
      host: endpoint?.host ?? null,
      isCodingPlan,
      isAggregator,
      models,
      lower,
    }
    providers.set(id, provider)
    if (endpoint) {
      const urlList = byBaseUrl.get(endpoint.full) ?? []
      urlList.push(provider)
      byBaseUrl.set(endpoint.full, urlList)
      const hostList = byHost.get(endpoint.host) ?? []
      hostList.push(provider)
      byHost.set(endpoint.host, hostList)
    }
  }
  return providers.size ? { providers, byBaseUrl, byHost } : null
}

function findInProvider(provider: CatalogProvider, id: string): CatalogModel | null {
  const direct = provider.models.get(id) ?? provider.lower.get(id.toLowerCase())
  if (direct) return direct
  const noModels = id.replace(/^models\//i, "")
  if (noModels !== id) {
    const found = provider.models.get(noModels) ?? provider.lower.get(noModels.toLowerCase())
    if (found) return found
  }
  if (/:free$/i.test(noModels)) return null
  const noVariant = noModels.replace(/:[^/]+$/, "")
  const candidates = new Set<string>([noVariant, noVariant.replace(/(?<=\d)\.(?=\d)/g, "-"), noVariant.replace(/(?<=\d)-(?=\d)/g, ".")])
  for (const key of candidates) {
    const found = provider.models.get(key) ?? provider.lower.get(key.toLowerCase())
    if (found) return found
  }
  return null
}

function mergeCatalog(target: CatalogModel, found: CatalogModel | null): boolean {
  if (!found) return false
  if (target.contextTokens === undefined && found.contextTokens !== undefined) target.contextTokens = found.contextTokens
  if (!target.usdPerMtok && found.usdPerMtok) target.usdPerMtok = found.usdPerMtok
  return target.contextTokens !== undefined && target.usdPerMtok !== undefined
}

const finalize = (result: CatalogModel): CatalogModel | null => (result.contextTokens !== undefined || result.usdPerMtok ? result : null)

export function lookupCatalogModel(catalog: ModelCatalog, provider: { name: string; api: LlmApi; baseUrl?: string }, modelId: string): CatalogModel | null {
  const raw = modelId.trim()
  if (!raw) return null
  const target = normalizeHttpUrl(effectiveBaseUrl(provider.api, provider.baseUrl))
  const nameLower = provider.name.trim().toLowerCase()
  const candidates: CatalogProvider[] = []
  const seen = new Set<string>()
  const add = (entry: CatalogProvider | undefined) => {
    if (!entry || seen.has(entry.id)) return
    seen.add(entry.id)
    candidates.push(entry)
  }

  if (target) {
    const exact = catalog.byBaseUrl.get(target.full) ?? []
    for (const entry of exact) if (entry.id === nameLower) add(entry)
    for (const entry of exact) if (!entry.isCodingPlan) add(entry)
    for (const entry of exact) add(entry)

    const sameHost = catalog.byHost.get(target.host) ?? []
    const ancestors = sameHost
      .filter((entry) => entry.url && target.full.startsWith(`${entry.url}/`))
      .sort(
        (a, b) => Number(b.id === nameLower) - Number(a.id === nameLower) || b.url!.length - a.url!.length || Number(a.isCodingPlan) - Number(b.isCodingPlan),
      )
    for (const entry of ancestors) add(entry)

    const descendants = sameHost
      .filter((entry) => entry.url && entry.url.startsWith(`${target.full}/`) && (!entry.isCodingPlan || entry.id === nameLower))
      .sort((a, b) => Number(b.id === nameLower) - Number(a.id === nameLower) || a.url!.length - b.url!.length)
    for (const entry of descendants) add(entry)

    const known = KNOWN_HOST_PROVIDERS.get(target.host)
    if (known) add(catalog.providers.get(known))
  }
  add(catalog.providers.get(nameLower))
  if (target) {
    for (const entry of catalog.byHost.get(target.host) ?? []) {
      if (!entry.isCodingPlan) add(entry)
    }
  }

  const result: CatalogModel = {}
  for (const entry of candidates) {
    if (mergeCatalog(result, findInProvider(entry, raw))) return result
  }

  if (/:free$/i.test(raw)) return finalize(result)

  const slash = raw.indexOf("/")
  if (slash > 0) {
    const vendor = raw.slice(0, slash).toLowerCase()
    const rest = raw.slice(slash + 1)
    if (vendor !== "models") {
      const vendorProvider = catalog.providers.get(vendor)
      if (vendorProvider && mergeCatalog(result, findInProvider(vendorProvider, rest))) return result
    }
  }

  if (!candidates.length) {
    const stripped = raw.replace(/^models\//i, "")
    const family = familyOf(stripped)
    const ranked: { tier: number; found: CatalogModel }[] = []
    for (const entry of catalog.providers.values()) {
      if (entry.isCodingPlan) continue
      const found = findInProvider(entry, raw)
      if (!found) continue
      const paid = !!found.usdPerMtok && (found.usdPerMtok.input > 0 || found.usdPerMtok.output > 0)
      const tier = entry.isAggregator ? 3 : family && entry.id === family ? 0 : paid ? 1 : 2
      ranked.push({ tier, found })
    }
    ranked.sort((a, b) => a.tier - b.tier)
    for (const item of ranked) {
      if (mergeCatalog(result, item.found)) return result
    }
  }

  return finalize(result)
}

async function fetchCatalog(url: string): Promise<ModelCatalog | null> {
  if (!normalizeHttpUrl(url)) return null
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    })
    if (REDIRECT_STATUSES.has(response.status) || !response.ok) {
      await response.body?.cancel()
      return null
    }
    const { data, truncated } = await readCapped(response, MAX_CATALOG_BYTES)
    if (truncated) return null
    return parseModelCatalog(JSON.parse(data.toString("utf8")))
  } catch {
    return null
  }
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

export async function loadModelCatalog(ctx: Ctx, signal?: AbortSignal): Promise<ModelCatalog | null> {
  if (signal?.aborted) throw signal.reason ?? new Error("Aborted")
  const url = ctx.modelCatalogUrl.trim()
  if (!url) return null
  const now = Date.now()
  const cached = ctx.runtime.modelCatalog
  if (cached && cached.url === url) {
    const ttl = cached.ok ? CATALOG_TTL_MS : CATALOG_FAILURE_TTL_MS
    if (!cached.pending && now - cached.at < ttl) return cached.value
    if (cached.pending) return waitWithSignal(cached.pending, signal)
  }
  const pending = fetchCatalog(url).then((value) => {
    const current = ctx.runtime.modelCatalog
    if (current && current.pending === pending) {
      ctx.runtime.modelCatalog = { url, at: Date.now(), ok: value !== null, value }
    }
    return value
  })
  ctx.runtime.modelCatalog = { url, at: now, ok: false, value: null, pending }
  return waitWithSignal(pending, signal)
}
