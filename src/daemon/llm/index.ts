import Anthropic from "@anthropic-ai/sdk"
import type { Config } from "../config.ts"
import type { Ctx } from "../context.ts"
import { nowIso, openJson, sealJson } from "../crypto.ts"
import { ApiError, invalid } from "../errors.ts"

export type LlmRole = keyof Config["models"]
export type LlmCall = {
  role: LlmRole
  system: string
  messages: Anthropic.MessageParam[]
  tools?: Anthropic.ToolUnion[]
  toolChoice?: Anthropic.ToolChoice
  maxTokens?: number
  signal?: AbortSignal
}
export type LlmReply = { content: Anthropic.ContentBlock[]; stopReason: Anthropic.StopReason | null; tokensIn: number; tokensOut: number; usd: number }
export type Llm = (call: LlmCall) => Promise<LlmReply>

type ProviderConfig = { apiKey: string; baseUrl?: string }

const PROVIDERS = ["anthropic", "search:brave"]

const USD_PER_MTOK: [RegExp, { input: number; output: number }][] = [
  [/^claude-(fable|mythos)-5-2/, { input: 8, output: 40 }],
  [/^claude-(fable|mythos)-5/, { input: 10, output: 50 }],
  [/^claude-opus-5-5/, { input: 4, output: 20 }],
  [/^claude-opus-(5|4-[5-8])/, { input: 5, output: 25 }],
  [/^claude-sonnet-5/, { input: 2, output: 10 }],
  [/^claude-sonnet-4/, { input: 3, output: 15 }],
  [/^claude-haiku-5-5/, { input: 0.1, output: 0.5 }],
  [/^claude-haiku-4-5/, { input: 1, output: 5 }],
]
const CACHE_READ_FACTOR = 0.1
const CACHE_WRITE_FACTOR = 1.25

export function failureText(error: unknown): string {
  if (!(error instanceof Anthropic.APIError)) return error instanceof Error ? error.message : String(error)
  const status = error.status as number | undefined
  if (status === 401 || status === 403) return "the AI provider refused hortus's API key. Ask a System Admin to check it."
  if (status === 429) return "the AI provider is limiting requests right now. Try again in a minute."
  if (status === undefined) return "the AI provider could not be reached. Try again in a minute."
  if (status >= 500) return "the AI provider is overloaded or unavailable right now. Try again in a minute."
  return (error.error as { error?: { message?: string } } | undefined)?.error?.message ?? error.message
}

export function priceFor(settings: Config["models"][LlmRole]): { input: number; output: number } {
  const price = settings.usd_per_mtok ?? USD_PER_MTOK.find(([pattern]) => pattern.test(settings.model))?.[1]
  if (!price) throw new ApiError(500, "unknown_model_price", `No price is known for model "${settings.model}". Add usd_per_mtok to it in hortusd.json so budgets can be enforced.`)
  return price
}

export function setProvider(ctx: Ctx, name: string, config: ProviderConfig): void {
  if (!PROVIDERS.includes(name)) throw invalid(`Unknown provider "${name}". Supported: ${PROVIDERS.join(", ")}.`)
  if (!config.apiKey.trim()) throw invalid("The API key can't be empty.")
  ctx.db.tx(() =>
    ctx.db.run(
      "INSERT INTO llm_providers (name, encrypted_config, updated) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET encrypted_config = excluded.encrypted_config, updated = excluded.updated",
      name,
      sealJson(ctx.key, { ...config, apiKey: config.apiKey.trim() }),
      nowIso(),
    ),
  )
}

function thinking(model: string, reasoning: boolean | undefined): Anthropic.ThinkingConfigParam | undefined {
  if (/haiku-4-5/.test(model)) return undefined
  if (reasoning !== false) return { type: "adaptive" }
  if (/opus-5-5|fable|mythos/.test(model)) return undefined
  return { type: "disabled" }
}

export function createLlm(ctx: Ctx): Llm {
  return async (call) => {
    const settings = ctx.config.models[call.role]
    const price = priceFor(settings)
    const row = ctx.db.get<{ encrypted_config: Buffer }>("SELECT encrypted_config FROM llm_providers WHERE name = ?", settings.provider)
    if (settings.provider !== "anthropic" || !row) throw new ApiError(503, "provider_missing", `No API key is configured for "${settings.provider}". Run "hortus provider set ${settings.provider}".`)
    const provider = openJson<ProviderConfig>(ctx.key, row.encrypted_config)
    const client = new Anthropic({ apiKey: provider.apiKey, baseURL: provider.baseUrl })
    const effort = settings.reasoning === false ? "low" : settings.effort
    const message = await client.messages
      .stream(
        {
          model: settings.model,
          max_tokens: call.maxTokens ?? settings.max_tokens ?? 16000,
          system: [{ type: "text", text: call.system, cache_control: { type: "ephemeral" } }],
          messages: call.messages,
          tools: call.tools,
          tool_choice: call.toolChoice,
          thinking: thinking(settings.model, settings.reasoning),
          output_config: effort && !/haiku-4-5/.test(settings.model) ? { effort } : undefined,
        },
        { signal: call.signal },
      )
      .finalMessage()
    const { usage } = message
    const cacheRead = usage.cache_read_input_tokens ?? 0
    const cacheWrite = usage.cache_creation_input_tokens ?? 0
    const tokensIn = usage.input_tokens + cacheRead + cacheWrite
    const usd = ((usage.input_tokens + cacheRead * CACHE_READ_FACTOR + cacheWrite * CACHE_WRITE_FACTOR) * price.input + usage.output_tokens * price.output) / 1_000_000
    return { content: message.content, stopReason: message.stop_reason, tokensIn, tokensOut: usage.output_tokens, usd }
  }
}
