import { webServiceOf } from "./search.ts"

export const LLM_APIS = ["anthropic", "openai_chat", "openai_responses"] as const
export type LlmApi = (typeof LLM_APIS)[number]

export const LLM_ROLES = ["agent", "subagent_fast", "classifier_stage1", "classifier_stage2", "pi_detector"] as const
export type LlmRole = (typeof LLM_ROLES)[number]
export const OPTIONAL_LLM_ROLES: readonly LlmRole[] = ["subagent_fast"]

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
  subagent_fast: "Fast subagents",
  classifier_stage1: "Safety check (fast screen)",
  classifier_stage2: "Safety check (full review)",
  pi_detector: "Prompt-injection check",
}

export const LLM_ROLE_DESCRIPTIONS: Record<LlmRole, string> = {
  agent: "Plans work, answers questions and runs tools in sessions. Subagents use it too, unless they are set to the fast model.",
  subagent_fast:
    "Runs subagents the agent starts with the fast model, such as the read-only Explore subagent that searches files for it. Pick a quicker, cheaper model than the agent's.",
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
const EMBEDDING_PROVIDER_NAME = /^embedding:[a-zA-Z0-9._-]+$/

export function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export const isSearchProvider = (name: string): boolean => webServiceOf(name) !== null
export const isEmbeddingProvider = (name: string): boolean => name.length <= 64 && EMBEDDING_PROVIDER_NAME.test(name)
export const isValidLlmProviderName = (name: string): boolean => PROVIDER_NAME.test(name)
export const isValidProviderName = (name: string): boolean => isSearchProvider(name) || isEmbeddingProvider(name) || isValidLlmProviderName(name)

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

export type ModelSetupProblem = "not configured" | "no API key" | "no API format" | "no price"

const EMPTY_SET: ReadonlySet<string> = new Set()

export function modelSetupProblem(
  m: { provider: string; hasPrice: boolean } | null,
  readyProviders: ReadonlySet<string>,
  missingApiProviders: ReadonlySet<string> = EMPTY_SET,
): ModelSetupProblem | null {
  if (!m) return "not configured"
  if (missingApiProviders.has(m.provider)) return "no API format"
  if (!readyProviders.has(m.provider)) return "no API key"
  if (!m.hasPrice) return "no price"
  return null
}
