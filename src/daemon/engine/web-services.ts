import type { WebServiceId } from "../../shared/search.ts"

export type SearchHit = { title: string; url: string; snippet: string }
export type ServiceRequest = { method: "GET" | "POST"; url: URL; headers: Record<string, string>; body?: unknown; answersText?: true }

type Json = Record<string, unknown>
type Adapter = {
  base: string | null
  search: (base: string, query: string, count: number, key: string) => ServiceRequest
  hits: (body: Json) => SearchHit[]
  read?: (base: string, url: string, key: string) => ServiceRequest
  page?: (body: Json | string, url: string) => string | null
  failed?: (body: Json) => boolean
}

const str = (value: unknown): string => (typeof value === "string" ? value : "")
const first = (...values: unknown[]): string => values.map(str).find(Boolean) ?? ""
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((item): item is Json => !!item && typeof item === "object") : [])
const obj = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {})
const bearer = (key: string): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {})
const JSON_HEADERS = { accept: "application/json", "content-type": "application/json" }

const endpoint = (base: string, path: string, query: Record<string, string> = {}): URL => {
  const url = new URL(`${base.replace(/\/+$/, "")}${path}`)
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value)
  return url
}
const post = (url: URL, headers: Record<string, string>, body: unknown): ServiceRequest => ({
  method: "POST",
  url,
  headers: { ...JSON_HEADERS, ...headers },
  body,
})
const get = (url: URL, headers: Record<string, string> = {}): ServiceRequest => ({ method: "GET", url, headers: { accept: "application/json", ...headers } })
const hitsOf = (items: Json[], title: (item: Json) => string, url: (item: Json) => string, snippet: (item: Json) => string): SearchHit[] =>
  items.map((item) => ({ title: title(item), url: url(item), snippet: snippet(item) })).filter((hit) => /^https?:\/\//i.test(hit.url))
const googleHits = (body: Json, key: string) =>
  hitsOf(
    list(body[key]),
    (r) => str(r.title),
    (r) => str(r.link),
    (r) => str(r.snippet),
  )
const hasError = (body: Json) => !!body.error
const hasErrors = (body: Json) => list(body.errors).length > 0 || list(body.error).length > 0

export const ADAPTERS: Record<WebServiceId, Adapter> = {
  brave: {
    base: "https://api.search.brave.com",
    search: (base, q, n, key) => get(endpoint(base, "/res/v1/web/search", { q, count: String(n) }), { "x-subscription-token": key }),
    hits: (body) =>
      hitsOf(
        list(obj(body.web).results),
        (r) => str(r.title),
        (r) => str(r.url),
        (r) => str(r.description),
      ),
  },
  tavily: {
    base: "https://api.tavily.com",
    search: (base, query, n, key) =>
      post(endpoint(base, "/search"), bearer(key), { query, search_depth: "basic", max_results: n, include_answer: false, include_raw_content: false }),
    hits: (body) =>
      hitsOf(
        list(body.results),
        (r) => str(r.title),
        (r) => str(r.url),
        (r) => str(r.content),
      ),
  },
  exa: {
    base: "https://api.exa.ai",
    search: (base, query, n, key) =>
      post(endpoint(base, "/search"), { "x-api-key": key }, { query, type: "auto", numResults: n, contents: { highlights: true } }),
    hits: (body) =>
      hitsOf(
        list(body.results),
        (r) => str(r.title),
        (r) => str(r.url),
        (r) => (Array.isArray(r.highlights) ? r.highlights.map(str).join(" ") : str(r.text).slice(0, 1000)),
      ),
    read: (base, url, key) => post(endpoint(base, "/contents"), { "x-api-key": key }, { urls: [url], text: true }),
    page: (body) => {
      const result = list(obj(body).results)[0]
      return result ? str(result.text) || null : null
    },
    failed: (body) => list(body.statuses).some((s) => s.status === "error"),
  },
  jina: {
    base: "https://s.jina.ai",
    search: (base, q, n, key) =>
      get(endpoint(base, `/${encodeURIComponent(q)}`, { count: String(n) }), {
        ...bearer(key),
        "x-respond-with": "no-content",
        "x-retain-images": "none",
      }),
    hits: (body) =>
      hitsOf(
        Array.isArray(body) ? list(body) : list(body.data),
        (r) => str(r.title),
        (r) => str(r.url),
        (r) => str(r.description),
      ),
    read: (_base, url, key) => ({
      method: "GET",
      url: new URL(`https://r.jina.ai/${url}`),
      headers: { accept: "text/markdown", "x-no-cache": "true", "x-retain-images": "none", ...bearer(key) },
      answersText: true,
    }),
    page: (body) => {
      const text = str(body)
      if (/^\s*\{/.test(text)) return null
      const marker = text.indexOf("Markdown Content:")
      const content = (marker >= 0 ? text.slice(marker + "Markdown Content:".length) : text).trim()
      return !content || /^(Loading\.\.\.|Please enable JavaScript)/i.test(content) ? null : content
    },
    failed: (body) => typeof body.code === "number" && body.code !== 200,
  },
  firecrawl: {
    base: "https://api.firecrawl.dev",
    search: (base, query, n, key) => post(endpoint(base, "/v2/search"), bearer(key), { query, limit: n, sources: ["web"] }),
    hits: (body) => {
      const data = body.data
      const items = Array.isArray(data) ? list(data) : list(obj(data).web)
      return hitsOf(
        items,
        (r) => first(r.title, obj(r.metadata).title),
        (r) => first(r.url, obj(r.metadata).sourceURL, obj(r.metadata).url),
        (r) => first(r.description, r.snippet, obj(r.metadata).description),
      )
    },
    read: (base, url, key) => post(endpoint(base, "/v2/scrape"), bearer(key), { url, formats: ["markdown"], onlyMainContent: true }),
    page: (body) => {
      return str(obj(obj(body).data).markdown) || null
    },
    failed: (body) => body.success === false,
  },
  kagi: {
    base: "https://kagi.com",
    search: (base, query, n, key) => post(endpoint(base, "/api/v1/search"), bearer(key), { query, limit: n }),
    hits: (body) => {
      const data = body.data
      const items = Array.isArray(data) ? list(data.flat(2)) : list(obj(data).search)
      return hitsOf(
        items,
        (r) => first(r.title, r.name),
        (r) => first(r.url, r.href, r.link),
        (r) => first(r.snippet, r.description, r.summary),
      )
    },
    read: (base, url, key) => post(endpoint(base, "/api/v1/extract"), bearer(key), { pages: [{ url }] }),
    page: (body) => {
      const envelope = obj(body)
      const item = Array.isArray(envelope.data) ? list(envelope.data)[0] : obj(envelope.data ?? envelope)
      return (item && first(item.markdown, item.content, item.text)) || null
    },
    failed: hasErrors,
  },
  perplexity: {
    base: "https://api.perplexity.ai",
    search: (base, query, n, key) => post(endpoint(base, "/search"), bearer(key), { query, max_results: n }),
    hits: (body) =>
      hitsOf(
        list(body.results),
        (r) => str(r.title),
        (r) => str(r.url),
        (r) => str(r.snippet),
      ),
  },
  linkup: {
    base: "https://api.linkup.so",
    search: (base, q, n, key) => post(endpoint(base, "/v1/search"), bearer(key), { q, depth: "fast", outputType: "searchResults", maxResults: n }),
    hits: (body) =>
      hitsOf(
        list(body.results).filter((r) => r.type === undefined || r.type === "text"),
        (r) => str(r.name),
        (r) => str(r.url),
        (r) => str(r.content),
      ),
  },
  parallel: {
    base: "https://api.parallel.ai",
    search: (base, query, n, key) =>
      post(endpoint(base, "/v1/search"), { "x-api-key": key }, { objective: query, search_queries: [query], advanced_settings: { max_results: n } }),
    hits: (body) =>
      hitsOf(
        list(body.results),
        (r) => str(r.title),
        (r) => str(r.url),
        (r) => (Array.isArray(r.excerpts) ? str(r.excerpts[0]) : ""),
      ),
    read: (base, url, key) => post(endpoint(base, "/v1/extract"), { "x-api-key": key }, { urls: [url], advanced_settings: { full_content: true } }),
    page: (body, url) => {
      const results = list(obj(body).results)
      const result = results.find((r) => r.url === url) ?? results[0]
      if (!result) return null
      return str(result.full_content) || (Array.isArray(result.excerpts) ? result.excerpts.map(str).join("\n\n") : "") || null
    },
    failed: (body) => Array.isArray(body.errors) && body.errors.length > 0,
  },
  you: {
    base: "https://ydc-index.io",
    search: (base, query, n, key) => post(endpoint(base, "/v1/search"), { "x-api-key": key }, { query, count: n }),
    hits: (body) =>
      hitsOf(
        list(obj(body.results).web),
        (r) => str(r.title),
        (r) => str(r.url),
        (r) => str(r.description) || (Array.isArray(r.snippets) ? str(r.snippets[0]) : ""),
      ),
  },
  serper: {
    base: "https://google.serper.dev",
    search: (base, q, n, key) => post(endpoint(base, "/search"), { "x-api-key": key }, { q, num: n }),
    hits: (body) => googleHits(body, "organic"),
  },
  serpapi: {
    base: "https://serpapi.com",
    search: (base, q, n, key) => get(endpoint(base, "/search.json", { engine: "google", q, num: String(n), api_key: key })),
    hits: (body) => googleHits(body, "organic_results"),
    failed: hasError,
  },
  searchapi: {
    base: "https://www.searchapi.io",
    search: (base, q, _n, key) => get(endpoint(base, "/api/v1/search", { engine: "google", q }), bearer(key)),
    hits: (body) => googleHits(body, "organic_results"),
    failed: hasError,
  },
  searxng: {
    base: null,
    search: (base, q, _n, key) => get(endpoint(base, "/search", { q, format: "json" }), bearer(key)),
    hits: (body) =>
      hitsOf(
        list(body.results),
        (r) => str(r.title),
        (r) => str(r.url),
        (r) => str(r.content),
      ),
  },
}
