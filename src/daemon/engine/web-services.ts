import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { DomUtils, parseDocument } from "htmlparser2"

import type { WebServiceId } from "../../shared/search.ts"

export type SearchHit = { title: string; url: string; snippet: string }
export type SearchAnswer = { answer?: string; hits: SearchHit[] }
export type ServiceRequest = {
  method: "GET" | "POST"
  url: URL
  headers: Record<string, string>
  body?: unknown
  answersText?: true
  timeoutMs?: number
  okStatuses?: number[]
}
export type ServiceSettings = { base: string; key: string; options: Record<string, string> }
export type ServiceTools = {
  call: (request: ServiceRequest) => Promise<unknown>
  mcp: (url: URL, headers: Record<string, string>, tool: string | string[], args: Record<string, unknown>) => Promise<string>
  settings: ServiceSettings
  signal: AbortSignal
}

export class ServiceFailed extends Error {
  status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

type Json = Record<string, unknown>
type Adapter = {
  base: string
  search?: (t: ServiceTools, query: string, count: number) => Promise<SearchAnswer>
  read?: (t: ServiceTools, url: string) => Promise<string | null>
  failed?: (body: Json) => boolean
}
type Field = string | string[] | ((item: Json) => string)

const str = (value: unknown): string => (typeof value === "string" ? value : "")
const first = (...values: unknown[]): string => values.map(str).find(Boolean) ?? ""
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((item): item is Json => !!item && typeof item === "object") : [])
const obj = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {})
const bearer = (key: string): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {})
const JSON_HEADERS = { accept: "application/json", "content-type": "application/json" }
const SLOW_MS = 120_000

const endpoint = (base: string, path: string, query: Record<string, string> = {}): URL => {
  const url = new URL(`${base.replace(/\/+$/, "")}${path}`)
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value)
  return url
}
const post = (url: URL, headers: Record<string, string>, body: unknown, extra: Partial<ServiceRequest> = {}): ServiceRequest => ({
  method: "POST",
  url,
  headers: { ...JSON_HEADERS, ...headers },
  body,
  ...extra,
})
const get = (url: URL, headers: Record<string, string> = {}, extra: Partial<ServiceRequest> = {}): ServiceRequest => ({
  method: "GET",
  url,
  headers: { accept: "application/json", ...headers },
  ...extra,
})

const pick = (item: Json, how: Field): string => (typeof how === "function" ? how(item) : first(...[how].flat().map((key) => item[key])))
const hitsOf = (items: Json[], title: Field, url: Field, snippet: Field): SearchHit[] =>
  items.map((item) => ({ title: pick(item, title), url: pick(item, url), snippet: pick(item, snippet) })).filter((hit) => /^https?:\/\//i.test(hit.url))
const found = (hits: SearchHit[], answer?: string): SearchAnswer => ({ hits, ...(answer?.trim() ? { answer: answer.trim() } : {}) })
const json = async (t: ServiceTools, request: ServiceRequest): Promise<Json> => obj(await t.call(request))
const uniqueByUrl = (hits: SearchHit[]): SearchHit[] => hits.filter((hit, i) => hits.findIndex((other) => other.url === hit.url) === i)
const textBlocks = (text: string): SearchHit[] =>
  text
    .split(/^Title: /m)
    .slice(1)
    .map((raw) => {
      const block = raw.replace(/\n---\s*$/, "")
      const [title = "", ...rest] = block.split("\n")
      const url =
        rest
          .find((line) => line.startsWith("URL: "))
          ?.slice(5)
          .trim() ?? ""
      const body = block.split(/\n(?:Text|Highlights):\s*\n?/)[1] ?? ""
      return { title: title.trim(), url, snippet: body.trim().slice(0, 1000) }
    })
const parseMaybeJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

const firstExcerpt = (r: Json) => (Array.isArray(r.excerpts) ? str(r.excerpts[0]) : "")

function resultsOrBlocks(text: string, snippet: Field): SearchHit[] {
  const results = obj(parseMaybeJson(text)).results
  if (Array.isArray(results)) return hitsOf(list(results), "title", "url", snippet)
  const hits = textBlocks(text).filter((hit) => /^https?:\/\//i.test(hit.url))
  if (!hits.length) throw new ServiceFailed("its answer could not be read")
  return hits
}

function pageOf(results: Json[], url: string): string | null {
  const result = results.find((r) => r.url === url) ?? results[0]
  return (result && (str(result.full_content) || (Array.isArray(result.excerpts) ? result.excerpts.map(str).join("\n\n") : "")).trim()) || null
}

async function gemini(t: ServiceTools, prompt: string, tool: Json): Promise<{ candidate: Json; text: string }> {
  const model = encodeURIComponent(t.settings.options.model ?? "")
  const body = await json(
    t,
    post(
      endpoint(t.settings.base, `/v1beta/models/${model}:generateContent`),
      { "x-goog-api-key": t.settings.key },
      { contents: [{ role: "user", parts: [{ text: prompt }] }], tools: [tool] },
      { timeoutMs: SLOW_MS },
    ),
  )
  const candidate = list(body.candidates)[0] ?? {}
  const text = list(obj(candidate.content).parts)
    .map((part) => str(part.text))
    .join("\n")
    .trim()
  return { candidate, text }
}

const hasError = (body: Json) => !!body.error
const hasErrors = (body: Json) => list(body.errors).length > 0 || (typeof body.errors === "string" && !!body.errors)
const hasDetail = (body: Json) => !!str(body.detail)

function responsesAnswer(body: Json): SearchAnswer {
  const output = list(body.output)
  const parts = output.filter((item) => item.type === "message").flatMap((item) => list(item.content))
  const cited = parts.flatMap((part) => list(part.annotations)).filter((note) => note.type === "url_citation")
  const searched = output
    .filter((item) => /_search_call$/.test(str(item.type)))
    .flatMap((item) => [...list(obj(item.action).sources), ...list(item.sources), ...list(item.results)])
  const listed = (Array.isArray(body.citations) ? body.citations : []).map((c): Json => (typeof c === "string" ? { url: c } : obj(c)))
  const hits = hitsOf([...cited, ...searched, ...listed], ["title", "caption"], ["url", "source_website_url"], () => "")
  return found(uniqueByUrl(hits), parts.map((part) => str(part.text)).join("\n"))
}

function serverSentEvents(text: string): { event: string; data: unknown }[] {
  return text.split(/\r?\n\r?\n/).flatMap((frame) => {
    const lines = frame.split(/\r?\n/)
    const event =
      lines
        .find((line) => line.startsWith("event:"))
        ?.slice(6)
        .trim() ?? "message"
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
    return data ? [{ event, data: parseMaybeJson(data) }] : []
  })
}

const MARKDOWN_ESCAPE = /\\([/.,:()&+#>|!_\-"'])/g
const unescapeMarkdown = (text: string) =>
  text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((piece, i) => (i % 2 ? piece : piece.replace(MARKDOWN_ESCAPE, "$1")))
    .join("")

const DUCK_GAP_MS = 10_000
const DUCK_PAUSE_MS = 30 * 60_000
const DUCK_WAIT_MS = 20_000
const DUCK_WINDOW_MS = 10 * 60_000
const DUCK_STARTS_PER_WINDOW = 10
type DuckPace = { next: number; pausedUntil: number; pauseMs: number; starts: number[] }
const duckPace = new Map<string, DuckPace>()
const hasClass = (element: { attribs: Record<string, string> }, name: string) => (element.attribs.class ?? "").split(/\s+/).includes(name)

function botCheck(duck: DuckPace): ServiceFailed {
  duck.pausedUntil = Date.now() + duck.pauseMs
  duck.pauseMs = Math.min(duck.pauseMs * 2, 2 * 60 * 60_000)
  return new ServiceFailed("it asked for a bot check, so hortus pauses it for a while")
}

function duckResults(html: string, base: string, duck: DuckPace): SearchHit[] {
  const doc = parseDocument(html)
  if (DomUtils.findOne((e) => hasClass(e, "anomaly-modal__box") || e.attribs.id === "challenge-form", doc.children)) throw botCheck(duck)
  duck.pauseMs = DUCK_PAUSE_MS
  const items = DomUtils.findAll((e) => hasClass(e, "result") && !hasClass(e, "result--ad"), doc.children).flatMap((result) => {
    const anchor = DomUtils.findOne((e) => hasClass(e, "result__a"), result.children)
    const snippet = DomUtils.findOne((e) => hasClass(e, "result__snippet"), result.children)
    const href = anchor?.attribs.href
    const title = anchor ? DomUtils.textContent(anchor).trim() : ""
    if (!title || !href || !URL.canParse(href, base)) return []
    const link = new URL(href, base)
    return [{ title, url: link.searchParams.get("uddg") ?? link.href, snippet: snippet ? DomUtils.textContent(snippet).trim() : "" }]
  })
  const hits = hitsOf(items, "title", "url", "snippet")
  if (!hits.length && !DomUtils.findOne((e) => hasClass(e, "no-results__message"), doc.children)) throw new ServiceFailed("its answer could not be read")
  return hits
}

export const ADAPTERS: Record<WebServiceId, Adapter> = {
  brave: {
    base: "https://api.search.brave.com",
    search: async (t, q, n) => {
      const body = await json(t, get(endpoint(t.settings.base, "/res/v1/web/search", { q, count: String(n) }), { "x-subscription-token": t.settings.key }))
      return found(hitsOf(list(obj(body.web).results), "title", "url", "description"))
    },
  },
  tavily: {
    base: "https://api.tavily.com",
    search: async (t, query, n) => {
      const body = await json(
        t,
        post(endpoint(t.settings.base, "/search"), bearer(t.settings.key), {
          query,
          search_depth: "basic",
          max_results: n,
          include_answer: false,
          include_raw_content: false,
        }),
      )
      return found(hitsOf(list(body.results), "title", "url", "content"))
    },
  },
  exa: {
    base: "https://api.exa.ai",
    search: async (t, query, n) => {
      const body = await json(
        t,
        post(endpoint(t.settings.base, "/search"), { "x-api-key": t.settings.key }, { query, type: "auto", numResults: n, contents: { highlights: true } }),
      )
      return found(
        hitsOf(list(body.results), "title", "url", (r) => (Array.isArray(r.highlights) ? r.highlights.map(str).join(" ") : str(r.text).slice(0, 1000))),
      )
    },
    read: async (t, url) =>
      str(list((await json(t, post(endpoint(t.settings.base, "/contents"), { "x-api-key": t.settings.key }, { urls: [url], text: true }))).results)[0]?.text) ||
      null,
    failed: (body) => list(body.statuses).some((s) => s.status === "error"),
  },
  jina: {
    base: "https://s.jina.ai",
    search: async (t, q, n) => {
      const body = await t.call(
        get(endpoint(t.settings.base, `/${encodeURIComponent(q)}`, { count: String(n) }), {
          ...bearer(t.settings.key),
          "x-respond-with": "no-content",
          "x-retain-images": "none",
        }),
      )
      return found(hitsOf(Array.isArray(body) ? list(body) : list(obj(body).data), "title", "url", "description"))
    },
    read: async (t, url) => {
      const text = str(
        await t.call(
          get(
            new URL(`https://r.jina.ai/${url}`),
            { accept: "text/markdown", "x-no-cache": "true", "x-retain-images": "none", ...bearer(t.settings.key) },
            { answersText: true },
          ),
        ),
      )
      if (/^\s*\{/.test(text)) return null
      const marker = text.indexOf("Markdown Content:")
      const content = (marker >= 0 ? text.slice(marker + "Markdown Content:".length) : text).trim()
      return !content || /^(Loading\.\.\.|Please enable JavaScript)/i.test(content) ? null : content
    },
    failed: (body) => typeof body.code === "number" && body.code !== 200,
  },
  firecrawl: {
    base: "https://api.firecrawl.dev",
    search: async (t, query, n) => {
      const body = await json(t, post(endpoint(t.settings.base, "/v2/search"), bearer(t.settings.key), { query, limit: n, sources: ["web"] }))
      const items = Array.isArray(body.data) ? list(body.data) : list(obj(body.data).web)
      return found(
        hitsOf(
          items,
          (r) => first(r.title, obj(r.metadata).title),
          (r) => first(r.url, obj(r.metadata).sourceURL, obj(r.metadata).url),
          (r) => first(r.description, r.snippet, obj(r.metadata).description),
        ),
      )
    },
    read: async (t, url) =>
      str(
        obj((await json(t, post(endpoint(t.settings.base, "/v2/scrape"), bearer(t.settings.key), { url, formats: ["markdown"], onlyMainContent: true }))).data)
          .markdown,
      ) || null,
    failed: (body) => body.success === false,
  },
  kagi: {
    base: "https://kagi.com",
    search: async (t, query, n) => {
      const body = await json(t, post(endpoint(t.settings.base, "/api/v1/search"), bearer(t.settings.key), { query, limit: n }))
      const items = Array.isArray(body.data) ? list(body.data.flat(2)) : list(obj(body.data).search)
      return found(hitsOf(items, ["title", "name"], ["url", "href", "link"], ["snippet", "description", "summary"]))
    },
    read: async (t, url) => {
      const body = await json(t, post(endpoint(t.settings.base, "/api/v1/extract"), bearer(t.settings.key), { pages: [{ url }] }))
      const item = Array.isArray(body.data) ? list(body.data)[0] : obj(body.data ?? body)
      return (item && first(item.markdown, item.content, item.text)) || null
    },
    failed: hasErrors,
  },
  perplexity: {
    base: "https://api.perplexity.ai",
    search: async (t, query, n) =>
      found(
        hitsOf(
          list((await json(t, post(endpoint(t.settings.base, "/search"), bearer(t.settings.key), { query, max_results: n }))).results),
          "title",
          "url",
          "snippet",
        ),
      ),
  },
  linkup: {
    base: "https://api.linkup.so",
    search: async (t, q, n) => {
      const body = await json(
        t,
        post(endpoint(t.settings.base, "/v1/search"), bearer(t.settings.key), { q, depth: "fast", outputType: "searchResults", maxResults: n }),
      )
      return found(
        hitsOf(
          list(body.results).filter((r) => r.type === undefined || r.type === "text"),
          "name",
          "url",
          "content",
        ),
      )
    },
  },
  parallel: {
    base: "https://api.parallel.ai",
    search: async (t, query, n) => {
      const body = await json(
        t,
        post(
          endpoint(t.settings.base, "/v1/search"),
          { "x-api-key": t.settings.key },
          { objective: query, search_queries: [query], advanced_settings: { max_results: n } },
        ),
      )
      return found(hitsOf(list(body.results), "title", "url", firstExcerpt))
    },
    read: async (t, url) =>
      pageOf(
        list(
          (
            await json(
              t,
              post(endpoint(t.settings.base, "/v1/extract"), { "x-api-key": t.settings.key }, { urls: [url], advanced_settings: { full_content: true } }),
            )
          ).results,
        ),
        url,
      ),
    failed: (body) => Array.isArray(body.errors) && body.errors.length > 0,
  },
  you: {
    base: "https://ydc-index.io",
    search: async (t, query, n) => {
      const body = await json(t, post(endpoint(t.settings.base, "/v1/search"), { "x-api-key": t.settings.key }, { query, count: n }))
      return found(hitsOf(list(obj(body.results).web), "title", "url", (r) => str(r.description) || (Array.isArray(r.snippets) ? str(r.snippets[0]) : "")))
    },
  },
  serper: {
    base: "https://google.serper.dev",
    search: async (t, q, n) =>
      found(
        hitsOf(
          list((await json(t, post(endpoint(t.settings.base, "/search"), { "x-api-key": t.settings.key }, { q, num: n }))).organic),
          "title",
          "link",
          "snippet",
        ),
      ),
  },
  serpapi: {
    base: "https://serpapi.com",
    search: async (t, q, n) =>
      found(
        hitsOf(
          list(
            (await json(t, get(endpoint(t.settings.base, "/search.json", { engine: "google", q, num: String(n), api_key: t.settings.key })))).organic_results,
          ),
          "title",
          "link",
          "snippet",
        ),
      ),
    failed: hasError,
  },
  searchapi: {
    base: "https://www.searchapi.io",
    search: async (t, q) =>
      found(
        hitsOf(
          list((await json(t, get(endpoint(t.settings.base, "/api/v1/search", { engine: "google", q }), bearer(t.settings.key)))).organic_results),
          "title",
          "link",
          "snippet",
        ),
      ),
    failed: hasError,
  },
  searxng: {
    base: "",
    search: async (t, q) =>
      found(
        hitsOf(
          list((await json(t, get(endpoint(t.settings.base, "/search", { q, format: "json" }), bearer(t.settings.key)))).results),
          "title",
          "url",
          "content",
        ),
      ),
  },
  openai: {
    base: "https://api.openai.com/v1",
    search: async (t, query, n) =>
      responsesAnswer(
        await json(
          t,
          post(
            endpoint(t.settings.base, "/responses"),
            bearer(t.settings.key),
            {
              model: t.settings.options.model,
              instructions: `Search the web and return a concise answer grounded only in the web results. Include clickable source citations in the response text when possible. Prefer around ${n} distinct sources.`,
              input: [{ role: "user", content: [{ type: "input_text", text: query }] }],
              tools: [{ type: "web_search" }],
              include: ["web_search_call.action.sources"],
              tool_choice: "required",
              store: false,
            },
            { timeoutMs: SLOW_MS },
          ),
        ),
      ),
    failed: hasError,
  },
  xai: {
    base: "https://api.x.ai/v1",
    search: async (t, query, n) =>
      responsesAnswer(
        await json(
          t,
          post(
            endpoint(t.settings.base, "/responses"),
            bearer(t.settings.key),
            {
              model: t.settings.options.model,
              input: `Search the web and answer using only what the web results say. Cite your sources inline. Prefer around ${n} distinct sources.\n\n${query}`,
              tools: [{ type: "web_search" }],
            },
            { timeoutMs: SLOW_MS },
          ),
        ),
      ),
    failed: hasError,
  },
  mistral: {
    base: "https://api.mistral.ai",
    search: async (t, query, n) => {
      const body = await json(
        t,
        post(
          endpoint(t.settings.base, "/v1/conversations"),
          bearer(t.settings.key),
          {
            inputs: [{ role: "user", content: `Prefer up to ${n} distinct sources.\n\n${query}` }],
            stream: false,
            model: t.settings.options.model,
            tools: [{ type: "web_search" }],
          },
          { timeoutMs: SLOW_MS },
        ),
      )
      const outputs = list(body.outputs).filter((item) => item.type === "message.output")
      const chunks = outputs.flatMap((item) => (typeof item.content === "string" ? [{ type: "text", text: item.content }] : list(item.content)))
      const text = chunks.filter((chunk) => chunk.type === "text").map((chunk) => str(chunk.text))
      return found(
        uniqueByUrl(
          hitsOf(
            chunks.filter((chunk) => chunk.type === "tool_reference"),
            "title",
            "url",
            "description",
          ),
        ),
        text.join(""),
      )
    },
  },
  gemini: {
    base: "https://generativelanguage.googleapis.com",
    search: async (t, query) => {
      const { candidate, text } = await gemini(t, query, { google_search: {} })
      const chunks = list(obj(candidate.groundingMetadata).groundingChunks).map((chunk) => obj(chunk.web))
      return found(uniqueByUrl(hitsOf(chunks, "title", "uri", () => "")), text)
    },
    read: async (t, url) => {
      const prompt = `Extract the complete readable content from this URL as clean markdown.\nInclude the page title, all text content, code blocks, and tables.\nDo not summarize — extract the full content.\n\nURL: ${url}`
      const { candidate, text } = await gemini(t, prompt, { url_context: {} })
      const meta = obj(candidate.urlContextMetadata ?? candidate.url_context_metadata)
      const checked = list(meta.urlMetadata ?? meta.url_metadata)[0] ?? {}
      if (/UNSAFE|ERROR/.test(first(checked.urlRetrievalStatus, checked.url_retrieval_status))) return null
      return text.length >= 50 ? text : null
    },
    failed: hasError,
  },
  deepseek: {
    base: "https://api.deepseek.com",
    search: async (t, q, n) => {
      const body = await json(
        t,
        post(endpoint(t.settings.base, "/v1/tools/search"), bearer(t.settings.key), { query: Array.from(q).slice(0, 128).join(""), count: n }),
      )
      return found(hitsOf(list(body.results), "title", "url", ["summary", "snippet"]))
    },
    read: async (t, url) =>
      unescapeMarkdown(
        str((await json(t, post(endpoint(t.settings.base, "/v1/tools/fetch"), bearer(t.settings.key), { url }, { timeoutMs: 60_000 }))).content),
      ).trim() || null,
    failed: hasError,
  },
  ollama: {
    base: "https://ollama.com",
    search: async (t, query, n) =>
      found(
        hitsOf(
          list((await json(t, post(endpoint(t.settings.base, "/api/web_search"), bearer(t.settings.key), { query, max_results: Math.min(n, 10) }))).results),
          "title",
          "url",
          "content",
        ),
      ),
    read: async (t, url) =>
      str((await json(t, post(endpoint(t.settings.base, "/api/web_fetch"), bearer(t.settings.key), { url }, { timeoutMs: 60_000 }))).content).trim() || null,
  },
  cloudflare: {
    base: "https://api.cloudflare.com",
    search: async (t, query, n) => {
      const path = `/client/v4/accounts/${encodeURIComponent(t.settings.options.account ?? "")}/ai/websearch/`
      const body = await json(
        t,
        post(endpoint(t.settings.base, path), bearer(t.settings.key), {
          query,
          provider: t.settings.options.backend,
          limit: Math.min(n, 10),
          options: { gateway: { id: t.settings.options.gateway } },
        }),
      )
      return found(hitsOf(Array.isArray(body.items) ? list(body.items) : list(obj(body.result).items), "title", "url", "description"))
    },
    failed: (body) => body.ok === false || body.success === false,
  },
  brightdata: {
    base: "https://api.brightdata.com",
    search: async (t, q, n) => {
      const google = endpoint("https://www.google.com", "/search", { q, num: String(Math.min(n + 5, 20)), brd_json: "1" })
      const body = await json(
        t,
        post(
          endpoint(t.settings.base, "/request"),
          bearer(t.settings.key),
          { url: google.href, zone: t.settings.options.zone, format: "raw", data_format: "parsed_light" },
          { timeoutMs: 60_000 },
        ),
      )
      return found(hitsOf(list(body.organic), "title", "link", "description"))
    },
    failed: hasErrors,
  },
  brightdata_unlocker: {
    base: "https://api.brightdata.com",
    read: async (t, url) =>
      str(
        await t.call(
          post(
            endpoint(t.settings.base, "/request"),
            bearer(t.settings.key),
            { url, zone: t.settings.options.zone, format: "raw", data_format: "markdown" },
            { answersText: true, timeoutMs: 60_000 },
          ),
        ),
      ).trim() || null,
  },
  crawl4ai: {
    base: "",
    read: async (t, url) =>
      str((await json(t, post(endpoint(t.settings.base, "/md"), bearer(t.settings.key), { url, f: "fit" }, { timeoutMs: 60_000 }))).markdown).trim() || null,
    failed: (body) => body.success !== true,
  },
  anysearch: {
    base: "https://api.anysearch.com",
    search: async (t, query, n) =>
      found(
        hitsOf(
          list(
            obj((await json(t, post(endpoint(t.settings.base, "/v1/search"), bearer(t.settings.key), { query, max_results: Math.min(n, 10) }))).data).results,
          ),
          "title",
          "url",
          "snippet",
        ),
      ),
    failed: (body) => body.code !== 0,
  },
  autom: {
    base: "https://api.autom.dev",
    search: async (t, query) =>
      found(
        hitsOf(
          list((await json(t, get(endpoint(t.settings.base, "/v1/google/search", { query }), { "x-api-key": t.settings.key }))).organic_results),
          "title",
          "link",
          "snippet",
        ),
      ),
  },
  bocha: {
    base: "https://api.bochaai.com",
    search: async (t, query, n) => {
      const body = await json(
        t,
        post(endpoint(t.settings.base, "/v1/web-search"), bearer(t.settings.key), { query, count: n, freshness: "noLimit", summary: true }),
      )
      return found(
        hitsOf(list(obj(obj(body.data).webPages).value), ["title", "name"], ["url", "link", "href"], ["summary", "snippet", "description", "content"]),
      )
    },
    failed: (body) => body.code !== undefined && Number(body.code) !== 200,
  },
  ceramic: {
    base: "https://api.ceramic.ai",
    search: async (t, query, n) =>
      found(
        hitsOf(
          list(
            obj(
              (await json(t, post(endpoint(t.settings.base, "/search"), bearer(t.settings.key), { query, maxResults: n, maxDescriptionLength: 1000 }))).result,
            ).results,
          ),
          "title",
          "url",
          "description",
        ),
      ),
  },
  cloro: {
    base: "https://api.cloro.dev",
    search: async (t, query) =>
      found(
        hitsOf(
          list(
            obj(
              (await json(t, post(endpoint(t.settings.base, "/v1/monitor/google"), bearer(t.settings.key), { query, country: "US" }, { timeoutMs: SLOW_MS })))
                .result,
            ).organicResults,
          ),
          "title",
          "link",
          "snippet",
        ),
      ),
    failed: (body) => body.success === false || !!str(obj(body.error).message),
  },
  outcrawl: {
    base: "https://api.outcrawl.ai",
    search: async (t, query, n) =>
      found(
        hitsOf(
          list((await json(t, post(endpoint(t.settings.base, "/v1/search"), bearer(t.settings.key), { query, limit: n }))).hits),
          "title",
          "url",
          "snippet",
        ),
      ),
    failed: hasError,
  },
  serpbase: {
    base: "https://api.serpbase.dev",
    search: async (t, q, n) => {
      const body = await json(t, get(endpoint(t.settings.base, "/google/search", { q, api_key: t.settings.key, num: String(n) })))
      return found(hitsOf(list(body.organic_results ?? body.organic ?? body.results), "title", ["link", "url"], ["snippet", "description"]))
    },
    failed: hasError,
  },
  serpdive: {
    base: "https://api.serpdive.com",
    search: async (t, query, n) => {
      const model = t.settings.options.model
      const body = await json(
        t,
        post(endpoint(t.settings.base, "/v1/search"), bearer(t.settings.key), {
          query,
          model,
          max_results: Math.min(n, 10),
          ...(model !== "krill" ? { answer: true } : {}),
        }),
      )
      return found(hitsOf(list(body.results), "title", "url", "content"), str(body.answer))
    },
  },
  serply: {
    base: "https://api.serply.io",
    search: async (t, q, n) =>
      found(
        hitsOf(
          list((await json(t, get(endpoint(t.settings.base, "/v1/search", { q, num: String(n) }), { "x-api-key": t.settings.key }))).results),
          "title",
          "link",
          "description",
        ),
      ),
    failed: hasDetail,
  },
  sofya: {
    base: "https://sofya.co",
    search: async (t, query, n) =>
      found(
        hitsOf(
          list(
            (await json(t, post(endpoint(t.settings.base, "/v1/search"), bearer(t.settings.key), { query, search_depth: "snippets", max_results: n }))).results,
          ),
          "title",
          "url",
          ["content", "description"],
        ),
      ),
    failed: hasDetail,
  },
  xcrawl: {
    base: "https://run.xcrawl.com",
    search: async (t, q) => {
      const api = endpoint(t.settings.base, "/v1/serp")
      const body = await json(t, post(api, bearer(t.settings.key), { engine: "google_search", q }))
      return found(
        hitsOf(
          list(body.organic_results),
          (r) => str(r.title) || str(r.link),
          (r) => (URL.canParse(str(r.link), api.href) ? new URL(str(r.link), api).href : ""),
          "snippet",
        ),
      )
    },
    failed: (body) => {
      const status = obj(body.search_metadata).status
      return status !== undefined && status !== "completed"
    },
  },
  keenable: {
    base: "https://api.keenable.ai",
    search: async (t, query, n) => {
      const headers = { "x-keenable-title": "hortus", ...(t.settings.key ? { "x-api-key": t.settings.key } : {}) }
      const body = await json(
        t,
        post(endpoint(t.settings.base, t.settings.key ? "/v1/search" : "/v1/search/public"), headers, { query, max_results: n, snippet_max_length: 500 }),
      )
      return found(hitsOf(list(body.results), "title", "url", ["snippet", "description"]))
    },
  },
  search1api: {
    base: "https://api.search1api.com",
    search: async (t, query, n) =>
      found(
        hitsOf(
          list((await json(t, post(endpoint(t.settings.base, "/search"), bearer(t.settings.key), { query, max_results: n, crawl_results: 0 }))).results),
          "title",
          "link",
          "snippet",
        ),
      ),
    read: async (t, url) =>
      str(obj((await json(t, post(endpoint(t.settings.base, "/crawl"), bearer(t.settings.key), { url }, { timeoutMs: 60_000 }))).results).content).trim() ||
      null,
  },
  searchinfinity: {
    base: "https://torchlight.byteintlapi.com",
    search: async (t, Query, n) =>
      found(
        hitsOf(
          list(obj((await json(t, post(endpoint(t.settings.base, "/search_api/web_search"), bearer(t.settings.key), { Query, Count: n }))).Result).WebResults),
          "Title",
          "Url",
          ["Summary", "Snippet"],
        ),
      ),
    failed: (body) => {
      const error = obj(obj(body.ResponseMetadata).Error)
      return !!(error.Code || error.Message)
    },
  },
  querit: {
    base: "https://api.querit.ai",
    search: async (t, query, n) =>
      found(
        hitsOf(
          list(obj((await json(t, post(endpoint(t.settings.base, "/v1/search"), bearer(t.settings.key), { query, count: n }))).results).result),
          "title",
          "url",
          "snippet",
        ),
      ),
    read: async (t, url) => {
      const body = await json(
        t,
        post(
          endpoint(t.settings.base, "/v1/contents"),
          bearer(t.settings.key),
          { urls: [url], format: "markdown", crawlTimeout: 30, extrasMeta: true },
          { timeoutMs: 60_000 },
        ),
      )
      const results = list(body.results)
      const result = results.find((r) => r.url === url || obj(r.extrasMeta).url === url) ?? results[0]
      return str(result?.content).trim() || null
    },
    failed: (body) => Number(body.error_code) !== 200,
  },
  tinyfish: {
    base: "https://api.search.tinyfish.ai",
    search: async (t, query) =>
      found(hitsOf(list((await json(t, get(endpoint(t.settings.base, "", { query }), { "x-api-key": t.settings.key }))).results), "title", "url", "snippet")),
    read: async (t, url) => {
      const body = await json(
        t,
        post(
          new URL("https://api.fetch.tinyfish.ai"),
          { "x-api-key": t.settings.key },
          { urls: [url], format: "markdown", per_url_timeout_ms: 110_000 },
          { timeoutMs: SLOW_MS },
        ),
      )
      const results = list(body.results)
      const result = results.find((r) => r.url === url || r.final_url === url) ?? results[0]
      const text = result?.text
      return (typeof text === "string" ? text : text ? JSON.stringify(text) : "").trim() || null
    },
  },
  valyu: {
    base: "https://api.valyu.ai",
    search: async (t, query, n) =>
      found(
        hitsOf(
          list((await json(t, post(endpoint(t.settings.base, "/v1/search"), { "x-api-key": t.settings.key }, { query, max_num_results: n }))).results),
          "title",
          "url",
          ["content", "description"],
        ),
      ),
    failed: (body) => body.success !== true,
  },
  specstream: {
    base: "https://api.specstream.ai",
    search: async (t, q) => {
      const body = await json(
        t,
        get(endpoint(t.settings.base, "/v1/web-search", { q: q.slice(0, 2000) }), { ...bearer(t.settings.key), "user-agent": "hortus" }),
      )
      return found(hitsOf(list(obj(body.data ?? body).sources), "title", "url", "snippet"))
    },
    read: async (t, url) => {
      const body = await json(
        t,
        post(
          endpoint(t.settings.base, "/v1/extract"),
          { ...bearer(t.settings.key), "user-agent": "hortus" },
          { urls: [url], format: "markdown" },
          { timeoutMs: 60_000 },
        ),
      )
      const result = list(obj(body.data ?? body).results)[0]
      return result?.status === "ok" ? str(result.text).trim() || null : null
    },
    failed: (body) => body.data === null && !!body.error,
  },
  tabstack: {
    base: "https://api.tabstack.ai",
    search: async (t, query) => {
      const mode = t.settings.options.mode
      const request = post(
        endpoint(t.settings.base, "/v1/research"),
        { ...bearer(t.settings.key), accept: "text/event-stream" },
        { query, mode },
        { answersText: true, timeoutMs: mode === "balanced" ? 300_000 : SLOW_MS },
      )
      const events = serverSentEvents(str(await t.call(request)))
      if (events.some((e) => e.event === "error")) throw new ServiceFailed("it reported an error")
      const complete = obj(events.find((e) => e.event === "complete")?.data)
      if (typeof complete.report !== "string") throw new ServiceFailed("its answer could not be read")
      const pages = list(obj(complete.metadata).citedPages)
      return found(
        hitsOf(pages, "title", "url", (r) => str(r.summary) || (Array.isArray(r.claims) ? r.claims.map(str).join(" ") : "")),
        complete.report,
      )
    },
    read: async (t, url) =>
      str(
        (await json(t, post(endpoint(t.settings.base, "/v1/extract/markdown"), bearer(t.settings.key), { url, metadata: true }, { timeoutMs: 90_000 })))
          .content,
      ).trim() || null,
  },
  baizhi: {
    base: "https://agent-toolkit.app.baizhi.cloud",
    search: async (t, query, n) => {
      const text = await t.mcp(endpoint(t.settings.base, "/mcp"), bearer(t.settings.key), "websearch_search", {
        query,
        count: n,
        need_summary: false,
        time_range: "month",
      })
      if (!text.trim()) throw new ServiceFailed("its answer could not be read")
      return found([], text)
    },
  },
  zai: {
    base: "https://api.z.ai",
    search: async (t, search_query) => {
      const url =
        t.settings.options.region === "china" ? "https://open.bigmodel.cn/api/mcp/web_search_prime/mcp" : "https://api.z.ai/api/mcp/web_search_prime/mcp"
      let parsed = parseMaybeJson(await t.mcp(new URL(url), bearer(t.settings.key), ["web_search_prime", "webSearchPrime"], { search_query }))
      if (typeof parsed === "string") parsed = parseMaybeJson(parsed)
      if (!Array.isArray(parsed)) throw new ServiceFailed("its answer could not be read")
      return found(hitsOf(list(parsed), "title", "link", "content"))
    },
  },
  kimi: {
    base: "https://api.kimi.com/coding",
    search: async (t, text_query) =>
      found(
        hitsOf(
          list(
            (await json(t, post(endpoint(t.settings.base, "/v1/search"), { ...bearer(t.settings.key), "x-msh-tool-call-id": randomUUID() }, { text_query })))
              .search_results,
          ),
          "title",
          "url",
          "snippet",
        ),
      ),
  },
  degoog: {
    base: "https://degoog.org",
    search: async (t, query) =>
      found(
        hitsOf(
          list((await json(t, post(endpoint(t.settings.base, "/api/search"), bearer(t.settings.key), { query, type: "web", page: 1 }))).results),
          (r) => str(r.title) || str(r.url),
          "url",
          ["snippet", "content"],
        ),
      ),
  },
  ninerouter: {
    base: "",
    search: async (t, query, n) => {
      const body = await json(
        t,
        post(endpoint(t.settings.base, "/search"), bearer(t.settings.key), { provider: t.settings.options.backend, query, max_results: n }),
      )
      return found(hitsOf(list(body.results), "title", "url", "snippet"), str(body.answer))
    },
  },
  exa_mcp: {
    base: "https://mcp.exa.ai",
    search: async (t, query, n) => {
      const text = await t.mcp(endpoint(t.settings.base, "/mcp", { tools: "web_search_exa" }), { "x-exa-source": "hortus" }, "web_search_exa", {
        query,
        numResults: n,
      })
      return found(resultsOrBlocks(text, (r) => str(r.text).slice(0, 1000)))
    },
  },
  parallel_mcp: {
    base: "https://search.parallel.ai",
    search: async (t, query) =>
      found(
        resultsOrBlocks(
          await t.mcp(endpoint(t.settings.base, "/mcp"), { ...bearer(t.settings.key), "user-agent": "hortus" }, "web_search", {
            objective: query,
            search_queries: [query],
          }),
          firstExcerpt,
        ),
      ),
    read: async (t, url) =>
      pageOf(
        list(
          obj(
            parseMaybeJson(
              await t.mcp(endpoint(t.settings.base, "/mcp"), { ...bearer(t.settings.key), "user-agent": "hortus" }, "web_fetch", {
                urls: [url],
                full_content: true,
              }),
            ),
          ).results,
        ),
        url,
      ),
  },
  duckduckgo: {
    base: "https://html.duckduckgo.com",
    search: async (t, q) => {
      const duck = duckPace.get(t.settings.base) ?? { next: 0, pausedUntil: 0, pauseMs: DUCK_PAUSE_MS, starts: [] }
      duckPace.set(t.settings.base, duck)
      const now = Date.now()
      if (now < duck.pausedUntil) throw new ServiceFailed("it asked for a bot check recently, so hortus is not using it for a while")
      duck.starts = duck.starts.filter((at) => at > now - DUCK_WINDOW_MS)
      if (duck.starts.length >= DUCK_STARTS_PER_WINDOW) throw new ServiceFailed("it was already searched 10 times in the last 10 minutes")
      const start = Math.max(now, duck.next)
      if (start - now > DUCK_WAIT_MS) throw new ServiceFailed("it is busy, because hortus spaces its searches 10 seconds apart")
      const before = duck.next
      duck.next = start + DUCK_GAP_MS
      duck.starts.push(start)
      if (start > now) {
        const giveBack = (error: unknown) => {
          duck.starts.splice(duck.starts.indexOf(start), 1)
          if (duck.next === start + DUCK_GAP_MS) duck.next = before
          throw error
        }
        await sleep(start - now, undefined, { signal: t.signal }).catch(giveBack)
        if (Date.now() < duck.pausedUntil) giveBack(new ServiceFailed("it asked for a bot check recently, so hortus is not using it for a while"))
      }
      const page = endpoint(t.settings.base, "/html/", { q })
      const request = get(page, { accept: "text/html", "user-agent": "Mozilla/5.0 (compatible; hortus)" }, { answersText: true, okStatuses: [200] })
      const html = await t.call(request).catch((error: unknown) => {
        throw error instanceof ServiceFailed && error.status === 202 ? botCheck(duck) : error
      })
      return found(duckResults(str(html), page.href, duck))
    },
  },
}
