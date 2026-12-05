import { webServiceOf } from "./search.ts"

export const LLM_APIS = ["anthropic", "openai_chat", "openai_responses"] as const
export type LlmApi = (typeof LLM_APIS)[number]

export const LLM_ROLES = ["agent", "classifier_stage1", "classifier_stage2", "pi_detector"] as const
export type LlmRole = (typeof LLM_ROLES)[number]

export const LLM_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
export type LlmEffort = (typeof LLM_EFFORTS)[number]

export type ModelPrice = { input: number; output: number; cacheRead?: number; cacheWrite?: number }

export const MAX_MODEL_PRICE = 10_000
export const DEFAULT_CACHE_READ_FACTOR = 0.1
export const DEFAULT_CACHE_WRITE_FACTOR = 1.25

export function roundUsd(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000
  return rounded === 0 ? 0 : rounded
}

export const LLM_ROLE_LABELS: Record<LlmRole, string> = {
  agent: "Agent",
  classifier_stage1: "Safety check (fast screen)",
  classifier_stage2: "Safety check (full review)",
  pi_detector: "Prompt-injection check",
}

export const LLM_ROLE_DESCRIPTIONS: Record<LlmRole, string> = {
  agent: "Plans work, answers questions and runs tools in sessions.",
  classifier_stage1: "Quickly decides whether a tool call needs a full safety review.",
  classifier_stage2: "Reviews flagged tool calls, plans and scheduled tasks.",
  pi_detector:
    "Scans untrusted files, web pages and messages for hidden instructions, summarizes web pages on request, and reads the first message of each new session to give it a short title.",
}

export const DEFAULT_BASE_URL: Record<LlmApi, string> = {
  anthropic: "https://api.anthropic.com",
  openai_responses: "https://api.openai.com/v1",
  openai_chat: "https://api.openai.com/v1",
}

const PROVIDER_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export const isSearchProvider = (name: string): boolean => webServiceOf(name) !== null
export const isValidLlmProviderName = (name: string): boolean => PROVIDER_NAME.test(name)
export const isValidProviderName = (name: string): boolean => isSearchProvider(name) || isValidLlmProviderName(name)

export function defaultApiForProvider(name: string): LlmApi | null {
  if (name === "anthropic") return "anthropic"
  if (name === "openai" || name === "openai-responses") return "openai_responses"
  if (name === "openai-chat") return "openai_chat"
  return null
}

export function parseBaseUrl(raw: string): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (hasControlChar(raw)) return { ok: false, error: "The base URL can't contain control characters or line breaks." }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: undefined }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: "Enter an http:// or https:// base URL." }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, error: "The base URL must start with http:// or https://." }
  if (parsed.username || parsed.password) return { ok: false, error: "The base URL can't contain a username or password." }
  if (parsed.search || parsed.hash || trimmed.includes("?") || trimmed.includes("#")) {
    return { ok: false, error: "The base URL can't contain a query string or fragment." }
  }
  return { ok: true, value: trimmed }
}

export function effectiveBaseUrl(api: LlmApi, baseUrl: string | null | undefined): string {
  const raw = baseUrl?.trim() || DEFAULT_BASE_URL[api]
  try {
    const parsed = new URL(raw)
    const path = parsed.pathname.replace(/\/+$/, "")
    return `${parsed.origin.toLowerCase()}${path}`
  } catch {
    return raw.replace(/\/+$/, "")
  }
}

export const isLegacyNonReasoningOpenAi = (model: string): boolean => /(?:^|\/)(gpt-4o|gpt-4\.1|gpt-4-|gpt-3\.5|chatgpt-4o)/i.test(model.trim())

export const isGpt5Zero = (model: string): boolean => /(?:^|\/)gpt-5(?:-(?:mini|nano))?(?:-20\d\d-\d\d-\d\d)?(?:$|:)/i.test(model.trim())

export const cannotDisableReasoning = (model: string): boolean =>
  isGpt5Zero(model) || /(?:^|\/)(claude-(?:opus-5[.-]5|fable|mythos)|o[134](?:-|$|:))/i.test(model.trim())

const KNOWN_PRICES: [RegExp, ModelPrice][] = [
  [/^claude-(fable|mythos)-5[.-]2/, { input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10 }],
  [/^claude-(fable|mythos)-5/, { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }],
  [/^claude-opus-5[.-]5/, { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }],
  [/^claude-opus-(5|4[.-][5-8])/, { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }],
  [/^claude-sonnet-5/, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
  [/^claude-sonnet-4/, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
  [/^claude-haiku-5[.-]5/, { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
  [/^claude-haiku-4[.-]5/, { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }],
  [/^gpt-5\.6-sol/, { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 }],
  [/^gpt-5\.6-terra/, { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 }],
  [/^gpt-5\.6-luna/, { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 }],
  [/^gpt-5(?:[.-]\d+)?-nano/, { input: 0.05, output: 0.4, cacheRead: 0.005 }],
  [/^gpt-5(?:[.-]\d+)?-mini/, { input: 0.25, output: 2, cacheRead: 0.025 }],
  [/^gpt-5(?:[.-]\d+)?(?:-|$)/, { input: 1.25, output: 10, cacheRead: 0.125 }],
  [/^gpt-4\.1-nano/, { input: 0.1, output: 0.4, cacheRead: 0.025 }],
  [/^gpt-4\.1-mini/, { input: 0.4, output: 1.6, cacheRead: 0.1 }],
  [/^gpt-4\.1(?:-|$)/, { input: 2, output: 8, cacheRead: 0.5 }],
  [/^gpt-4o-mini/, { input: 0.15, output: 0.6, cacheRead: 0.075 }],
  [/^gpt-4o(?:-|$)/, { input: 2.5, output: 10, cacheRead: 1.25 }],
  [/^o4-mini/, { input: 1.1, output: 4.4, cacheRead: 0.275 }],
  [/^o3-mini/, { input: 1.1, output: 4.4, cacheRead: 0.275 }],
  [/^o3(?:-|$)/, { input: 2, output: 8, cacheRead: 0.5 }],
]

export function knownModelPrice(model: string): ModelPrice | null {
  const normalized = model
    .trim()
    .toLowerCase()
    .replace(/^(anthropic|openai)\//, "")
    .replace(/:.*$/, "")
  return KNOWN_PRICES.find(([pattern]) => pattern.test(normalized))?.[1] ?? null
}

export const SUGGESTED_MODELS: Record<LlmApi, readonly string[]> = {
  anthropic: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-sonnet-4-6", "claude-haiku-4-5-20251001"],
  openai_responses: ["gpt-5.4", "gpt-5-mini", "gpt-5-nano", "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini", "o3", "o4-mini"],
  openai_chat: ["gpt-5.4", "gpt-5-mini", "gpt-5-nano", "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini", "o3", "o4-mini"],
}

export type ModelSetupProblem = "no API key" | "no price"

export function modelSetupProblem(
  m: { provider: string; model: string; hasCustomPrice: boolean },
  keyedProviders: ReadonlySet<string>,
): ModelSetupProblem | null {
  if (!keyedProviders.has(m.provider)) return "no API key"
  if (!m.hasCustomPrice && !knownModelPrice(m.model)) return "no price"
  return null
}
