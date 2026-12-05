import {
  cannotDisableReasoning,
  DEFAULT_CACHE_READ_FACTOR,
  DEFAULT_CACHE_WRITE_FACTOR,
  isGpt5Zero,
  type LlmApi,
  type LlmRole,
  type ModelPrice,
} from "../../shared/llm.ts"
import type { Config } from "../config.ts"

export type { LlmApi, LlmRole, ModelPrice }

export type LlmImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp"

export type LlmTextBlock = { type: "text"; text: string; cache?: boolean }
export type LlmImageBlock = { type: "image"; mimeType: LlmImageMediaType; data: string }
export type LlmToolUseBlock = { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
export type LlmToolResultBlock = {
  type: "tool_result"
  callId: string
  name?: string
  content: (LlmTextBlock | LlmImageBlock)[]
  isError: boolean
}
export type LlmOpaqueBlock = { type: "opaque"; source: string; data: unknown; keepOnEdit?: true }

export type LlmBlock = LlmTextBlock | LlmImageBlock | LlmToolUseBlock | LlmToolResultBlock | LlmOpaqueBlock
export type LlmMessage = { role: "user" | "assistant"; content: LlmBlock[] }
export type LlmTool = { name: string; description: string; inputSchema: Record<string, unknown> }
export type LlmToolChoice = "auto" | "none"
export type LlmStopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal"

export type LlmCall = {
  role: LlmRole
  workspaceId: string | null
  system: string
  messages: LlmMessage[]
  tools?: LlmTool[]
  toolChoice?: LlmToolChoice
  maxTokens?: number
  minMaxTokens?: number
  cacheKey?: string
  cacheUpTo?: number
  signal?: AbortSignal
}

export const resolveMaxTokens = (settings: ModelConfig, call: LlmCall) => Math.max(call.minMaxTokens ?? 0, settings.max_tokens ?? call.maxTokens ?? 16000)

export type LlmReply = {
  content: LlmBlock[]
  stopReason: LlmStopReason
  tokensIn: number
  tokensOut: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  usd: number
}

export type Llm = (call: LlmCall) => Promise<LlmReply>

export type ProviderConfig = { api?: LlmApi; apiKey: string; baseUrl?: string; readPages?: boolean; options?: Record<string, string> }
export type ModelConfig = NonNullable<Config["model_presets"][number]["models"][LlmRole]>

export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export const opaqueSource = (api: LlmApi, settings: ModelConfig): string => `${api}:${settings.provider}:${settings.model}`

export function isOpenRouter(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai")
  } catch {
    return false
  }
}

export function supportsPromptCacheKey(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "")
    return (
      host === "api.openai.com" ||
      host.endsWith(".openai.com") ||
      host === "openrouter.ai" ||
      host.endsWith(".openrouter.ai") ||
      host === "ollama.com" ||
      host.endsWith(".ollama.com") ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1"
    )
  } catch {
    return false
  }
}

export function openAiOffEffort(model: string): "low" | "minimal" | "none" {
  if (isGpt5Zero(model)) return "minimal"
  if (cannotDisableReasoning(model)) return "low"
  return "none"
}

export const noRedirectFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, { ...init, redirect: "manual" })
  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel()
    return new Response(JSON.stringify({ error: { message: "The AI provider returned a redirect, which is not allowed." } }), {
      status: response.status,
      headers: { "content-type": "application/json" },
    })
  }
  return response
}

export function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export const normZero = (value: number): number => (value === 0 ? 0 : value)

export function configPrice(raw: NonNullable<ModelConfig["usd_per_mtok"]>): ModelPrice {
  return {
    input: normZero(raw.input),
    output: normZero(raw.output),
    ...(raw.cache_read !== undefined ? { cacheRead: normZero(raw.cache_read) } : {}),
    ...(raw.cache_write !== undefined ? { cacheWrite: normZero(raw.cache_write) } : {}),
  }
}

export function tokenCost(uncachedInput: number, outputTokens: number, cacheRead: number, cacheWrite: number, price: ModelPrice): number {
  const readRate = price.cacheRead ?? price.input * DEFAULT_CACHE_READ_FACTOR
  const writeRate = price.cacheWrite ?? price.input * DEFAULT_CACHE_WRITE_FACTOR
  return (
    ((uncachedInput ? uncachedInput * price.input : 0) +
      (cacheRead ? cacheRead * readRate : 0) +
      (cacheWrite ? cacheWrite * writeRate : 0) +
      (outputTokens ? outputTokens * price.output : 0)) /
    1_000_000
  )
}

export function openAiCost(promptTokens: number, outputTokens: number, cacheRead: number, cacheWrite: number, price: ModelPrice): number {
  return tokenCost(Math.max(0, promptTokens - cacheRead - cacheWrite), outputTokens, cacheRead, cacheWrite, price)
}
