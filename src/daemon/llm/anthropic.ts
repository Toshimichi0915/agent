import Anthropic from "@anthropic-ai/sdk"

import { cannotDisableReasoning, DEFAULT_BASE_URL } from "../../shared/llm.ts"
import {
  noRedirectFetch,
  opaqueSource,
  resolveMaxTokens,
  type LlmBlock,
  type LlmCall,
  type LlmMessage,
  type LlmReply,
  type LlmStopReason,
  type ModelConfig,
  type ModelPrice,
  type ProviderConfig,
} from "./types.ts"

const CACHE: Anthropic.CacheControlEphemeral = { type: "ephemeral" }

const supportsAdaptiveThinking = (model: string): boolean =>
  /(?:^|\/)claude-(?:(?:opus|sonnet|haiku|fable|mythos)-5|(?:opus|sonnet)-4[.-][6-9])/i.test(model.trim())

function thinking(model: string, reasoning: boolean | undefined): Anthropic.ThinkingConfigParam | undefined {
  if (!supportsAdaptiveThinking(model)) return undefined
  if (reasoning !== false) return { type: "adaptive" }
  if (cannotDisableReasoning(model)) return undefined
  return { type: "disabled" }
}

function anthropicBaseUrl(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")
}

function toAnthropicBlocks(message: LlmMessage, source: string): Anthropic.ContentBlockParam[] {
  const blocks: Anthropic.ContentBlockParam[] = []
  for (const block of message.content) {
    switch (block.type) {
      case "text":
        if (message.role === "assistant" && !block.text.trim()) break
        blocks.push({ type: "text", text: block.text || " ", ...(block.cache && block.text.trim() ? { cache_control: CACHE } : {}) })
        break
      case "image":
        blocks.push({ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } })
        break
      case "tool_use":
        blocks.push({ type: "tool_use", id: block.id, name: block.name, input: block.input })
        break
      case "tool_result":
        blocks.push({
          type: "tool_result",
          tool_use_id: block.callId,
          is_error: block.isError,
          content: block.content.map((part) =>
            part.type === "text"
              ? { type: "text" as const, text: part.text }
              : { type: "image" as const, source: { type: "base64" as const, media_type: part.mimeType, data: part.data } },
          ),
        })
        break
      case "opaque":
        if (block.source === source) blocks.push(block.data as Anthropic.ContentBlockParam)
        break
    }
  }
  return blocks
}

function attachTailCache(messages: Anthropic.MessageParam[], cacheUpTo?: number): void {
  if (cacheUpTo === 0) return
  const lastIdx = cacheUpTo === undefined ? messages.length - 1 : Math.min(cacheUpTo, messages.length) - 1
  for (let m = lastIdx; m >= 0; m--) {
    const msg = messages[m]!
    if (typeof msg.content === "string") continue
    for (let i = msg.content.length - 1; i >= 0; i--) {
      const block = msg.content[i]!
      if (block.type === "text" && block.text.trim()) {
        block.cache_control = CACHE
        return
      }
      if (block.type === "image" || block.type === "tool_use" || block.type === "tool_result") {
        block.cache_control = CACHE
        return
      }
    }
  }
}

function mapStopReason(reason: Anthropic.StopReason | null): LlmStopReason {
  if (reason === "max_tokens") return "max_tokens"
  if (reason === "refusal") return "refusal"
  if (reason === "tool_use") return "tool_use"
  return "end_turn"
}

export async function callAnthropic(provider: ProviderConfig, settings: ModelConfig, price: ModelPrice, call: LlmCall): Promise<LlmReply> {
  const client = new Anthropic({
    apiKey: provider.apiKey,
    authToken: null,
    baseURL: anthropicBaseUrl(provider.baseUrl) ?? DEFAULT_BASE_URL.anthropic,
    fetch: noRedirectFetch,
  })
  const source = opaqueSource("anthropic", settings)
  const hasExplicitCache = call.messages.some((message) => message.content.some((block) => block.type === "text" && block.cache))
  const messages: Anthropic.MessageParam[] = call.messages.map((message) => ({ role: message.role, content: toAnthropicBlocks(message, source) }))
  if (call.role === "agent" && !hasExplicitCache) attachTailCache(messages, call.cacheUpTo)
  const tools: Anthropic.Tool[] | undefined = call.tools?.length
    ? call.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: { type: "object", ...tool.inputSchema, $schema: undefined } }))
    : undefined
  const toolChoice: Anthropic.ToolChoice | undefined = tools && call.toolChoice ? { type: call.toolChoice } : undefined
  const effort = settings.reasoning === false ? "low" : settings.effort
  const message = await client.messages
    .stream(
      {
        model: settings.model,
        max_tokens: resolveMaxTokens(settings, call),
        system: [{ type: "text", text: call.system, cache_control: CACHE }],
        messages,
        tools,
        tool_choice: toolChoice,
        thinking: thinking(settings.model, settings.reasoning),
        output_config: effort && supportsAdaptiveThinking(settings.model) ? { effort } : undefined,
      },
      { signal: call.signal },
    )
    .finalMessage()
  const { usage } = message
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? 0
  const tokensIn = usage.input_tokens + cacheRead + cacheWrite
  const readRate = price.cacheRead ?? price.input * 0.1
  const writeRate = price.cacheWrite ?? price.input * 1.25
  const usd = (usage.input_tokens * price.input + cacheRead * readRate + cacheWrite * writeRate + usage.output_tokens * price.output) / 1_000_000
  const content: LlmBlock[] = []
  for (const block of message.content) {
    if (block.type === "text") content.push({ type: "text", text: block.text })
    else if (block.type === "tool_use") {
      const input = block.input && typeof block.input === "object" && !Array.isArray(block.input) ? (block.input as Record<string, unknown>) : {}
      content.push({ type: "tool_use", id: block.id, name: block.name, input })
    } else if (block.type === "thinking" || block.type === "redacted_thinking") {
      content.push({ type: "opaque", source, data: block })
    }
  }
  return {
    content,
    stopReason: mapStopReason(message.stop_reason),
    tokensIn,
    tokensOut: usage.output_tokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    usd,
  }
}
