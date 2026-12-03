import { convert } from "html-to-text"
import { Worker } from "node:worker_threads"
import type { Ctx } from "../context.ts"
import { dispatcherFor, type EgressTarget } from "../core/egress.ts"
import { openJson } from "../crypto.ts"
import { ApiError } from "../errors.ts"
import { readCapped, safeFetch } from "../net/http.ts"

const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024
const TIMEOUT_MS = 30_000
const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search"
const TEXT_TYPES = /^(text\/|application\/(json|xml|xhtml\+xml|javascript|x-ndjson|yaml|x-yaml|toml)\b)/

const CONVERT_TIMEOUT_MS = 3000
const CONVERT_MEMORY_MB = 256
const NOT_CONVERTED = "(This page's HTML could not be turned into text.)"

function htmlToText(html: string, pageUrl: string): Promise<string> {
  return new Promise((done) => {
    const worker = new Worker(new URL("./html-worker.ts", import.meta.url), { workerData: { html, pageUrl }, resourceLimits: { maxOldGenerationSizeMb: CONVERT_MEMORY_MB } })
    const finish = (text: string) => {
      clearTimeout(timer)
      void worker.terminate()
      done(text)
    }
    const timer = setTimeout(finish, CONVERT_TIMEOUT_MS, NOT_CONVERTED)
    worker.once("message", finish)
    worker.once("error", () => finish(NOT_CONVERTED))
  })
}

const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])

export async function webFetch(ctx: Ctx, egress: EgressTarget, url: string, signal: AbortSignal): Promise<string> {
  const response = await safeFetch(url, { dispatcher: dispatcherFor(ctx, egress), signal: deadline(signal), redirects: { max: 5 }, headers: { accept: "text/html,text/plain;q=0.9,*/*;q=0.5" } })
  const type = (response.headers.get("content-type") ?? "").toLowerCase()
  if (!response.ok) {
    await response.body?.cancel()
    throw new ApiError(502, "fetch_failed", `The server answered ${response.status}.`)
  }
  if (type && !TEXT_TYPES.test(type)) {
    await response.body?.cancel()
    return `(${type.split(";")[0]} content: not shown)`
  }
  const { data, truncated } = await readCapped(response, MAX_DOWNLOAD_BYTES)
  const body = data.toString("utf8")
  const text = /html/.test(type) || /^\s*<(!doctype|html)/i.test(body) ? await htmlToText(body, response.url || url) : body
  return truncated ? `${text}\n[The page is larger than 4 MB; the rest was not downloaded.]` : text
}

type BraveResult = { title?: string; url?: string; description?: string }

export async function webSearch(ctx: Ctx, query: string, signal: AbortSignal): Promise<string> {
  const { provider, endpoint, max_results } = ctx.config.search
  const row = ctx.db.get<{ encrypted_config: Buffer }>("SELECT encrypted_config FROM llm_providers WHERE name = ?", `search:${provider}`)
  if (provider !== "brave" || !row) throw new ApiError(503, "search_unavailable", `Web search is not set up. A System Admin can add a Brave Search key under Settings → Admin → AI & models, or run "hortus provider set search:brave".`)
  const url = new URL(endpoint ?? BRAVE_ENDPOINT)
  url.searchParams.set("q", query)
  url.searchParams.set("count", String(max_results))
  const response = await safeFetch(url, {
    dispatcher: dispatcherFor(ctx, { allow: "none" }),
    signal: deadline(signal),
    redirects: { max: 0 },
    headers: { accept: "application/json", "x-subscription-token": openJson<{ apiKey: string }>(ctx.key, row.encrypted_config).apiKey },
  })
  const { data } = await readCapped(response, MAX_DOWNLOAD_BYTES)
  if (!response.ok) throw new ApiError(502, "search_failed", `The search service answered ${response.status}.`)
  const results = (JSON.parse(data.toString("utf8")) as { web?: { results?: BraveResult[] } }).web?.results ?? []
  if (!results.length) return "No results."
  return results.map((result, i) => `${i + 1}. ${result.title ?? ""}\n   ${result.url ?? ""}\n   ${convert(result.description ?? "", { wordwrap: false })}`).join("\n")
}
