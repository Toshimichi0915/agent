import { readFileSync } from "node:fs"
import { z } from "zod"

import { callAnthropic } from "../src/daemon/llm/anthropic.ts"
import { callOpenAiChat } from "../src/daemon/llm/openai-chat.ts"
import { callOpenAiResponses } from "../src/daemon/llm/openai-responses.ts"
import type { Llm, LlmCall, LlmReply, ModelConfig, ModelPrice, ProviderConfig } from "../src/daemon/llm/types.ts"
import { LLM_APIS, LLM_EFFORTS, type LlmApi } from "../src/shared/llm.ts"

const priceSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
})

export const evalModelSpecSchema = z.object({
  name: z.string().min(1),
  api: z.enum(LLM_APIS),
  provider: z.string().min(1).optional(),
  model: z.string().min(1),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().min(1).optional(),
  effort: z.enum(LLM_EFFORTS).optional(),
  reasoning: z.boolean().optional(),
  maxTokens: z.number().int().positive().optional(),
  price: priceSchema.optional(),
})

export const evalConfigSchema = z.object({
  models: z.array(evalModelSpecSchema).default([]),
})

export type EvalModelSpec = z.infer<typeof evalModelSpecSchema>
export type EvalConfig = z.infer<typeof evalConfigSchema>

export type EvalUsage = {
  calls: number
  tokensIn: number
  tokensOut: number
  usd: number
  durationMs: number
}

const SHORTCUTS: Record<string, { api: LlmApi; baseUrl?: string; apiKeyEnv?: string; defaultKey?: string }> = {
  anthropic: { api: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" },
  openai: { api: "openai_responses", apiKeyEnv: "OPENAI_API_KEY" },
  openai_responses: { api: "openai_responses", apiKeyEnv: "OPENAI_API_KEY" },
  "openai-responses": { api: "openai_responses", apiKeyEnv: "OPENAI_API_KEY" },
  openai_chat: { api: "openai_chat", apiKeyEnv: "OPENAI_API_KEY" },
  "openai-chat": { api: "openai_chat", apiKeyEnv: "OPENAI_API_KEY" },
  gemini: { api: "openai_chat", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKeyEnv: "GEMINI_API_KEY" },
  openrouter: { api: "openai_chat", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
  ollama: { api: "openai_chat", baseUrl: "http://127.0.0.1:11434/v1", defaultKey: "ollama" },
}

export function parseModelSpec(raw: string): EvalModelSpec {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error("Empty model spec. Use [name=]provider:model[@baseUrl].")

  let customName: string | undefined
  let rest = trimmed
  const eqIdx = rest.indexOf("=")
  const colonIdx = rest.indexOf(":")
  if (eqIdx > 0 && (colonIdx === -1 || eqIdx < colonIdx)) {
    customName = rest.slice(0, eqIdx).trim()
    rest = rest.slice(eqIdx + 1).trim()
  }

  let baseUrl: string | undefined
  const urlMatch = rest.match(/@(https?:\/\/\S+)$/)
  if (urlMatch) {
    baseUrl = urlMatch[1]
    rest = rest.slice(0, urlMatch.index).trim()
  }

  const sep = rest.indexOf(":")
  if (sep <= 0 || sep === rest.length - 1) {
    throw new Error(`Invalid model spec "${raw}". Expected [name=]provider:model[@baseUrl], for example anthropic:claude-sonnet-4-6 or gemini:gemini-2.5-pro.`)
  }
  const provider = rest.slice(0, sep).trim().toLowerCase()
  const model = rest.slice(sep + 1).trim()
  const preset = SHORTCUTS[provider]
  if (!preset) {
    throw new Error(`Unknown provider "${provider}" in "${raw}". Use one of: ${Object.keys(SHORTCUTS).join(", ")}.`)
  }

  const spec: EvalModelSpec = {
    name: customName || `${provider}:${model}`,
    api: preset.api,
    provider,
    model,
    baseUrl: baseUrl ?? preset.baseUrl,
    ...(preset.apiKeyEnv ? { apiKeyEnv: preset.apiKeyEnv } : {}),
    ...(preset.defaultKey ? { apiKey: preset.defaultKey } : {}),
  }
  return evalModelSpecSchema.parse(spec)
}

export function loadEvalConfig(opts: { configPath?: string; models?: string[] }, env: NodeJS.ProcessEnv = process.env): EvalConfig {
  const filePath = opts.configPath ?? env.EVAL_CONFIG
  let fileConfig: EvalConfig = { models: [] }
  if (filePath) {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown
    fileConfig = evalConfigSchema.parse(raw)
  }
  const cliModels = (opts.models ?? []).map(parseModelSpec)
  const models = [...fileConfig.models, ...cliModels]
  const seen = new Set<string>()
  for (const model of models) {
    if (seen.has(model.name)) throw new Error(`Duplicate eval model name "${model.name}". Give each model a unique name.`)
    seen.add(model.name)
  }
  return { models }
}

export function resolveApiKey(spec: EvalModelSpec, env: NodeJS.ProcessEnv = process.env): string {
  if (spec.apiKey) return spec.apiKey
  const candidates: string[] = []
  if (spec.apiKeyEnv) candidates.push(spec.apiKeyEnv)
  if (spec.apiKeyEnv === "GEMINI_API_KEY") candidates.push("GOOGLE_API_KEY")
  if (!spec.apiKeyEnv) {
    if (spec.api === "anthropic") candidates.push("ANTHROPIC_API_KEY")
    else candidates.push("OPENAI_API_KEY")
  }
  if (spec.baseUrl) candidates.push("EVAL_API_KEY")
  for (const name of candidates) {
    const value = env[name]?.trim()
    if (value) return value
  }
  throw new Error(`Missing API key for eval model "${spec.name}". Set ${candidates.join(" or ")}, or provide "apiKey" in the eval config.`)
}

function isRetryable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const status = (error as { status?: unknown }).status
  if (typeof status === "number" && (status === 429 || status >= 500)) return true
  const code = (error as { code?: unknown }).code
  return code === "ECONNRESET" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT"
}

export function createEvalLlm(
  spec: EvalModelSpec,
  opts: { env?: NodeJS.ProcessEnv; retries?: number; retryDelayMs?: number } = {},
): { llm: Llm; usage: () => EvalUsage } {
  const apiKey = resolveApiKey(spec, opts.env)
  const provider: ProviderConfig = {
    api: spec.api,
    apiKey,
    ...(spec.baseUrl ? { baseUrl: spec.baseUrl } : {}),
  }
  const settings: ModelConfig = {
    provider: spec.provider ?? spec.api,
    model: spec.model,
    ...(spec.effort ? { effort: spec.effort } : {}),
    ...(spec.reasoning !== undefined ? { reasoning: spec.reasoning } : {}),
    ...(spec.maxTokens ? { max_tokens: spec.maxTokens } : {}),
  }
  const price: ModelPrice = spec.price ?? { input: 0, output: 0 }
  const retries = opts.retries ?? 2
  const retryDelayMs = opts.retryDelayMs ?? 1500
  const stats: EvalUsage = { calls: 0, tokensIn: 0, tokensOut: 0, usd: 0, durationMs: 0 }

  const invoke = (call: LlmCall): Promise<LlmReply> => {
    if (spec.api === "anthropic") return callAnthropic(provider, settings, price, call)
    if (spec.api === "openai_chat") return callOpenAiChat(provider, settings, price, call)
    return callOpenAiResponses(provider, settings, price, call)
  }

  const llm: Llm = async (call) => {
    const start = Date.now()
    let lastError: unknown
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const reply = await invoke(call)
        stats.calls++
        stats.tokensIn += reply.tokensIn
        stats.tokensOut += reply.tokensOut
        stats.usd += reply.usd
        stats.durationMs += Date.now() - start
        return reply
      } catch (error) {
        lastError = error
        if (call.signal?.aborted || attempt === retries || !isRetryable(error)) throw error
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)))
      }
    }
    throw lastError
  }

  return { llm, usage: () => ({ ...stats }) }
}

export const CONFIG_EXAMPLE = {
  models: [
    { name: "claude", api: "anthropic", model: "claude-sonnet-4-6", apiKeyEnv: "ANTHROPIC_API_KEY" },
    { name: "gpt", api: "openai_responses", model: "gpt-5.4", apiKeyEnv: "OPENAI_API_KEY" },
    {
      name: "gemini",
      api: "openai_chat",
      model: "gemini-2.5-pro",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKeyEnv: "GEMINI_API_KEY",
    },
  ],
}
