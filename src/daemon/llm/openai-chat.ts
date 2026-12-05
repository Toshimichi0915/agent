import OpenAI from "openai"
import type { ChatCompletionContentPart, ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions"
import type { ReasoningEffort } from "openai/resources/shared"

import { DEFAULT_BASE_URL, isLegacyNonReasoningOpenAi } from "../../shared/llm.ts"
import { newId } from "../crypto.ts"
import {
  isOpenRouter,
  noRedirectFetch,
  opaqueSource,
  openAiCost,
  openAiOffEffort,
  parseToolArgs,
  resolveMaxTokens,
  supportsPromptCacheKey,
  type LlmBlock,
  type LlmCall,
  type LlmImageBlock,
  type LlmReply,
  type LlmStopReason,
  type LlmTextBlock,
  type ModelConfig,
  type ModelPrice,
  type ProviderConfig,
} from "./types.ts"

const CACHE = { type: "ephemeral" as const }

type CachePart = ChatCompletionContentPart & { cache_control?: typeof CACHE }
type ReasoningDetail = Record<string, unknown> & {
  type?: string
  format?: string
  index?: number
  id?: string
  text?: string
  summary?: string
  signature?: string
  data?: string
}
type OpaqueReasoning = { reasoning?: string; reasoning_content?: string; reasoning_details?: ReasoningDetail[] }

function isPrefixBoundReasoning(details: ReasoningDetail[]): boolean {
  return details.some((item) => {
    const format = typeof item.format === "string" ? item.format : ""
    if (/^google-gemini/i.test(format)) return false
    if (/^(anthropic-claude|openai-responses|xai-responses)/i.test(format)) return true
    return typeof item.signature === "string" && item.signature.length > 0
  })
}

function mergeReasoningDetails(acc: Map<string, ReasoningDetail>, incoming: unknown[]): void {
  for (const raw of incoming) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const item = raw as ReasoningDetail
    const key = `${item.type ?? "reasoning"}:${item.index ?? item.id ?? acc.size}`
    const prev = acc.get(key)
    if (!prev) {
      const cleaned: ReasoningDetail = {}
      for (const [field, value] of Object.entries(item)) {
        if (value !== undefined && value !== null) cleaned[field] = value
      }
      acc.set(key, cleaned)
      continue
    }
    const merged: ReasoningDetail = { ...prev }
    for (const [field, value] of Object.entries(item)) {
      if (value === undefined || value === null) continue
      if ((field === "text" || field === "summary") && typeof value === "string" && typeof merged[field] === "string") {
        merged[field] = merged[field] + value
      } else {
        merged[field] = value
      }
    }
    acc.set(key, merged)
  }
}

function toChatMessages(call: LlmCall, source: string, openRouter: boolean, explicitCache: boolean): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [
    openRouter && explicitCache
      ? ({ role: "system", content: [{ type: "text", text: call.system, cache_control: CACHE }] } as unknown as ChatCompletionMessageParam)
      : { role: "system", content: call.system },
  ]
  for (const message of call.messages) {
    if (message.role === "assistant") {
      const texts: string[] = []
      const toolCalls: NonNullable<OpenAI.ChatCompletionAssistantMessageParam["tool_calls"]> = []
      let opaque: OpaqueReasoning | undefined
      for (const block of message.content) {
        if (block.type === "text" && block.text.trim()) texts.push(block.text)
        else if (block.type === "tool_use") {
          toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } })
        } else if (block.type === "opaque" && block.source === source && block.data && typeof block.data === "object") {
          opaque = block.data as OpaqueReasoning
        }
      }
      const text = texts.join("\n")
      const assistant: OpenAI.ChatCompletionAssistantMessageParam & OpaqueReasoning = {
        role: "assistant",
        content: text || (toolCalls.length ? null : ""),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        ...(opaque ?? {}),
      }
      out.push(assistant)
      continue
    }

    const liftedImages: LlmImageBlock[] = []
    const userBlocks: (LlmTextBlock | LlmImageBlock)[] = []
    for (const block of message.content) {
      if (block.type === "tool_result") {
        const texts = block.content.filter((part): part is LlmTextBlock => part.type === "text").map((part) => part.text)
        const images = block.content.filter((part): part is LlmImageBlock => part.type === "image")
        if (images.length) {
          liftedImages.push(...images)
          texts.push("[The image returned by this tool is attached in the next user message.]")
        }
        out.push({ role: "tool", tool_call_id: block.callId, content: texts.join("\n") || "(no output)" })
      } else if (block.type === "text" || block.type === "image") {
        userBlocks.push(block)
      }
    }
    const trailing: (LlmTextBlock | LlmImageBlock)[] = [...liftedImages, ...userBlocks]
    if (!trailing.length) continue
    const useParts = trailing.some((part) => part.type === "image" || (openRouter && explicitCache && part.type === "text" && part.cache && part.text.trim()))
    if (!useParts) {
      out.push({ role: "user", content: trailing.map((part) => (part as LlmTextBlock).text).join("\n") })
    } else {
      const parts: CachePart[] = trailing.map((part) =>
        part.type === "text"
          ? { type: "text", text: part.text, ...(openRouter && explicitCache && part.cache && part.text.trim() ? { cache_control: CACHE } : {}) }
          : { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } },
      )
      out.push({ role: "user", content: parts })
    }
  }
  return out
}

function reasoningEffort(settings: ModelConfig): ReasoningEffort | undefined {
  if (isLegacyNonReasoningOpenAi(settings.model)) return undefined
  if (settings.reasoning === false) return openAiOffEffort(settings.model)
  return settings.effort
}

function mapStopReason(finishReason: string, hasTools: boolean, refused: boolean): LlmStopReason {
  if (finishReason === "length") return "max_tokens"
  if (finishReason === "content_filter" || (refused && !hasTools)) return "refusal"
  if (finishReason === "tool_calls" || hasTools) return "tool_use"
  return "end_turn"
}

export async function callOpenAiChat(provider: ProviderConfig, settings: ModelConfig, price: ModelPrice, call: LlmCall): Promise<LlmReply> {
  const client = new OpenAI({
    apiKey: provider.apiKey,
    baseURL: (provider.baseUrl ?? DEFAULT_BASE_URL.openai_chat).replace(/\/+$/, ""),
    organization: null,
    project: null,
    fetch: noRedirectFetch,
  })
  const source = opaqueSource("openai_chat", settings)
  const openRouter = isOpenRouter(provider.baseUrl)
  const explicitCache = call.messages.some((message) => message.content.some((block) => block.type === "text" && block.cache))
  const messages = toChatMessages(call, source, openRouter, explicitCache)
  const tools: ChatCompletionTool[] | undefined = call.tools?.length
    ? call.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: { type: "object", ...tool.inputSchema, $schema: undefined } },
      }))
    : undefined
  const effort = reasoningEffort(settings)
  const body: OpenAI.ChatCompletionCreateParamsStreaming & { cache_control?: typeof CACHE } = {
    model: settings.model,
    messages,
    max_completion_tokens: resolveMaxTokens(settings, call),
    stream: true,
    stream_options: { include_usage: true },
    ...(tools ? { tools, tool_choice: call.toolChoice ?? "auto" } : {}),
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(call.cacheKey && supportsPromptCacheKey(provider.baseUrl) ? { prompt_cache_key: call.cacheKey } : {}),
    ...(openRouter && call.role === "agent" && !explicitCache && call.cacheUpTo !== 0 ? { cache_control: CACHE } : {}),
  }

  const stream = await client.chat.completions.create(body, { signal: call.signal })
  let text = ""
  let refusal = ""
  let reasoning = ""
  let reasoningContent = ""
  const reasoningDetails = new Map<string, ReasoningDetail>()
  let finishReason: string | null = null
  let usage: OpenAI.CompletionUsage | undefined
  const calls = new Map<number, { id: string; name: string; args: string }>()
  const activeSlot = new Map<number, number>()

  for await (const chunk of stream) {
    if (chunk.usage) usage = chunk.usage
    const choice = chunk.choices?.[0]
    if (!choice) continue
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta as
      (typeof choice.delta & { reasoning?: string | null; reasoning_content?: string | null; reasoning_details?: unknown[] }) | undefined
    if (!delta) continue
    if (delta.content) text += delta.content
    if (delta.refusal) refusal += delta.refusal
    if (typeof delta.reasoning === "string") reasoning += delta.reasoning
    if (typeof delta.reasoning_content === "string") reasoningContent += delta.reasoning_content
    if (Array.isArray(delta.reasoning_details)) mergeReasoningDetails(reasoningDetails, delta.reasoning_details)
    const toolDeltas = delta.tool_calls ?? []
    for (const [pos, tc] of toolDeltas.entries()) {
      const hasIdx = typeof tc.index === "number" && Number.isInteger(tc.index) && tc.index >= 0
      let slot: number
      if (tc.id) {
        const matched = [...calls.entries()].find(([, entry]) => entry.id === tc.id)?.[0]
        if (matched !== undefined) slot = matched
        else if (hasIdx && !calls.get(tc.index)?.id) slot = tc.index
        else slot = calls.size ? Math.max(...calls.keys()) + 1 : 0
        if (hasIdx) activeSlot.set(tc.index, slot)
      } else if (hasIdx) {
        slot = activeSlot.get(tc.index) ?? tc.index
      } else {
        slot = toolDeltas.length > 1 ? pos : calls.size ? Math.max(...calls.keys()) : 0
      }
      const entry = calls.get(slot) ?? { id: "", name: "", args: "" }
      if (tc.id && !entry.id) entry.id = tc.id
      if (tc.function?.name) entry.name = tc.function.name
      if (tc.function?.arguments) entry.args += tc.function.arguments
      calls.set(slot, entry)
    }
  }

  if (call.signal?.aborted) throw call.signal.reason ?? new Error("Aborted")
  if (finishReason === "error") throw new Error("The AI provider failed while streaming the response.")
  if (!finishReason) throw new Error("The AI provider closed the response stream before finishing.")

  const orderedCalls =
    finishReason === "content_filter"
      ? []
      : [...calls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, entry]) => ({ id: entry.id || newId("call"), name: entry.name, input: parseToolArgs(entry.args) }))
  const content: LlmBlock[] = []
  if (orderedCalls.length && (reasoningDetails.size || reasoningContent || reasoning)) {
    const details = reasoningDetails.size ? [...reasoningDetails.values()] : null
    const data: OpaqueReasoning = details ? { reasoning_details: details } : reasoningContent ? { reasoning_content: reasoningContent } : { reasoning }
    const keepOnEdit = !details || !isPrefixBoundReasoning(details)
    content.push({ type: "opaque", source, data, ...(keepOnEdit ? { keepOnEdit: true } : {}) })
  }
  if (text) content.push({ type: "text", text })
  for (const toolCall of orderedCalls) content.push({ type: "tool_use", id: toolCall.id, name: toolCall.name, input: toolCall.input })

  const promptTokens = usage?.prompt_tokens ?? 0
  const outputTokens = usage?.completion_tokens ?? 0
  const cacheRead = usage?.prompt_tokens_details?.cached_tokens ?? 0
  const cacheWrite = (usage?.prompt_tokens_details as { cache_write_tokens?: number } | undefined)?.cache_write_tokens ?? 0
  return {
    content,
    stopReason: mapStopReason(finishReason, orderedCalls.length > 0, !!refusal && !text),
    tokensIn: promptTokens,
    tokensOut: outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    usd: openAiCost(promptTokens, outputTokens, cacheRead, cacheWrite, price),
  }
}
