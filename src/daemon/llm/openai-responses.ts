import OpenAI from "openai"
import type {
  FunctionTool,
  Response,
  ResponseCreateParamsStreaming,
  ResponseInput,
  ResponseInputContent,
  ResponseInputItem,
} from "openai/resources/responses/responses"
import type { Reasoning } from "openai/resources/shared"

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
const MIN_RESPONSES_OUTPUT_TOKENS = 16

function toResponsesInput(call: LlmCall, source: string): ResponseInput {
  const input: ResponseInput = []
  for (const message of call.messages) {
    if (message.role === "assistant") {
      let textBuf: string[] = []
      const flushText = () => {
        if (!textBuf.length) return
        input.push({ role: "assistant", content: [{ type: "output_text", text: textBuf.join("\n"), annotations: [] }] } as unknown as ResponseInputItem)
        textBuf = []
      }
      for (const block of message.content) {
        if (block.type === "opaque" && block.source === source) {
          flushText()
          input.push(block.data as ResponseInputItem)
        } else if (block.type === "text" && block.text.trim()) {
          textBuf.push(block.text)
        } else if (block.type === "tool_use") {
          flushText()
          input.push({ type: "function_call", call_id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) })
        }
      }
      flushText()
      continue
    }

    const userContent: ResponseInputContent[] = []
    for (const block of message.content) {
      if (block.type === "tool_result") {
        const images = block.content.filter((part): part is LlmImageBlock => part.type === "image")
        if (!images.length) {
          const text = block.content
            .filter((part): part is LlmTextBlock => part.type === "text")
            .map((part) => part.text)
            .join("\n")
          input.push({ type: "function_call_output", call_id: block.callId, output: text || "(no output)" })
        } else {
          const parts = block.content.map((part) =>
            part.type === "text"
              ? { type: "input_text" as const, text: part.text }
              : { type: "input_image" as const, image_url: `data:${part.mimeType};base64,${part.data}`, detail: "auto" as const },
          )
          input.push({ type: "function_call_output", call_id: block.callId, output: parts })
        }
      } else if (block.type === "text") {
        userContent.push({ type: "input_text", text: block.text })
      } else if (block.type === "image") {
        userContent.push({ type: "input_image", image_url: `data:${block.mimeType};base64,${block.data}`, detail: "auto" })
      }
    }
    if (userContent.length) input.push({ role: "user", content: userContent })
  }
  return input
}

function reasoningOptions(settings: ModelConfig): { reasoning?: Reasoning; include?: ["reasoning.encrypted_content"] } {
  if (isLegacyNonReasoningOpenAi(settings.model)) return {}
  if (settings.reasoning === false) return { reasoning: { effort: openAiOffEffort(settings.model) } }
  return {
    include: ["reasoning.encrypted_content"],
    ...(settings.effort ? { reasoning: { effort: settings.effort } } : {}),
  }
}

function mapStopReason(response: Response, hasTools: boolean, refused: boolean): LlmStopReason {
  if (response.status === "incomplete" && response.incomplete_details?.reason === "max_output_tokens") return "max_tokens"
  if (refused || (response.status === "incomplete" && response.incomplete_details?.reason === "content_filter")) return "refusal"
  if (hasTools) return "tool_use"
  return "end_turn"
}

export async function callOpenAiResponses(provider: ProviderConfig, settings: ModelConfig, price: ModelPrice, call: LlmCall): Promise<LlmReply> {
  const client = new OpenAI({
    apiKey: provider.apiKey,
    baseURL: (provider.baseUrl ?? DEFAULT_BASE_URL.openai_responses).replace(/\/+$/, ""),
    organization: null,
    project: null,
    fetch: noRedirectFetch,
  })
  const source = opaqueSource("openai_responses", settings)
  const openRouter = isOpenRouter(provider.baseUrl)
  const explicitCache = call.messages.some((message) => message.content.some((block) => block.type === "text" && block.cache))
  const tools: FunctionTool[] | undefined = call.tools?.length
    ? call.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: { type: "object", ...tool.inputSchema, $schema: undefined },
        strict: false,
      }))
    : undefined
  const body: ResponseCreateParamsStreaming & { cache_control?: typeof CACHE } = {
    model: settings.model,
    instructions: call.system,
    input: toResponsesInput(call, source),
    max_output_tokens: Math.max(MIN_RESPONSES_OUTPUT_TOKENS, resolveMaxTokens(settings, call)),
    store: false,
    stream: true,
    ...(tools ? { tools, tool_choice: call.toolChoice ?? "auto" } : {}),
    ...reasoningOptions(settings),
    ...(call.cacheKey && supportsPromptCacheKey(provider.baseUrl) ? { prompt_cache_key: call.cacheKey } : {}),
    ...(openRouter && call.role === "agent" && !explicitCache && call.cacheUpTo !== 0 ? { cache_control: CACHE } : {}),
  }

  const stream = await client.responses.create(body, { signal: call.signal })
  let final: Response | undefined
  for await (const event of stream) {
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      final = event.response
    } else if (event.type === "response.failed") {
      throw new Error(event.response?.error?.message ?? "The AI provider failed to complete the request.")
    } else if (event.type === "error") {
      throw new Error(event.message || "The AI provider returned a streaming error.")
    }
  }
  if (call.signal?.aborted) throw call.signal.reason ?? new Error("Aborted")
  if (!final) throw new Error("The AI provider closed the response stream before finishing.")

  const content: LlmBlock[] = []
  let hasTools = false
  let refused = false
  for (const item of final.output ?? []) {
    if (item.type === "reasoning" && item.encrypted_content) {
      content.push({
        type: "opaque",
        source,
        data: { type: "reasoning", id: item.id, summary: item.summary ?? [], encrypted_content: item.encrypted_content },
      })
    } else if (item.type === "message") {
      for (const part of item.content ?? []) {
        if (part.type === "output_text" && part.text) content.push({ type: "text", text: part.text })
        else if (part.type === "refusal") refused = true
      }
    } else if (item.type === "function_call") {
      hasTools = true
      content.push({ type: "tool_use", id: item.call_id || item.id || newId("call"), name: item.name, input: parseToolArgs(item.arguments ?? "") })
    }
  }

  const inputTokens = final.usage?.input_tokens ?? 0
  const outputTokens = final.usage?.output_tokens ?? 0
  const cacheRead = final.usage?.input_tokens_details?.cached_tokens ?? 0
  const cacheWrite = (final.usage?.input_tokens_details as { cache_write_tokens?: number } | undefined)?.cache_write_tokens ?? 0
  return {
    content,
    stopReason: mapStopReason(final, hasTools, refused && !content.some((block) => block.type === "text")),
    tokensIn: inputTokens,
    tokensOut: outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    usd: openAiCost(inputTokens, outputTokens, cacheRead, cacheWrite, price),
  }
}
