export type WebServiceOption = { id: string; label: string; default?: string; choices?: readonly string[]; required?: boolean; hint?: string }

export type WebServiceInfo = {
  label: string
  searches: boolean
  canReadPages: boolean
  key: "required" | "optional" | "self-hosted" | "none"
  baseUrl: "optional" | "required" | "none"
  keyHint?: string
  note?: string
  options?: readonly WebServiceOption[]
  byModel?: boolean
  searchesOnlyWithKey?: boolean
}

const model = (fallback: string): WebServiceOption => ({ id: "model", label: "Model", default: fallback })
const MODEL_NOTE = "A model searches the web and answers with its sources. Each search is billed as a model call."

const SERVICES = {
  brave: { label: "Brave Search", searches: true, canReadPages: false, key: "required", baseUrl: "optional", keyHint: "BSA…" },
  tavily: { label: "Tavily", searches: true, canReadPages: false, key: "required", baseUrl: "optional", keyHint: "tvly-…" },
  exa: { label: "Exa", searches: true, canReadPages: true, key: "required", baseUrl: "optional" },
  jina: {
    label: "Jina",
    searches: true,
    canReadPages: true,
    key: "optional",
    baseUrl: "none",
    keyHint: "jina_…",
    note: "Without an API key, Jina only reads pages and does not search.",
    searchesOnlyWithKey: true,
  },
  firecrawl: { label: "Firecrawl", searches: true, canReadPages: true, key: "self-hosted", baseUrl: "optional", keyHint: "fc-…" },
  kagi: { label: "Kagi", searches: true, canReadPages: true, key: "required", baseUrl: "optional" },
  perplexity: { label: "Perplexity", searches: true, canReadPages: false, key: "required", baseUrl: "optional", keyHint: "pplx-…" },
  linkup: { label: "Linkup", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  parallel: { label: "Parallel", searches: true, canReadPages: true, key: "required", baseUrl: "optional" },
  you: { label: "You.com", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  serper: { label: "Serper (Google)", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  serpapi: { label: "SerpApi (Google)", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  searchapi: { label: "SearchApi (Google)", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  searxng: { label: "SearXNG", searches: true, canReadPages: false, key: "self-hosted", baseUrl: "required" },
  openai: {
    label: "OpenAI (web search tool)",
    searches: true,
    canReadPages: false,
    key: "required",
    baseUrl: "optional",
    keyHint: "sk-…",
    note: MODEL_NOTE,
    byModel: true,
    options: [model("gpt-6-luna")],
  },
  xai: {
    label: "xAI Grok (web search tool)",
    searches: true,
    canReadPages: false,
    key: "required",
    baseUrl: "optional",
    keyHint: "xai-…",
    note: MODEL_NOTE,
    byModel: true,
    options: [model("grok-4.5")],
  },
  mistral: {
    label: "Mistral (web search tool)",
    searches: true,
    canReadPages: false,
    key: "required",
    baseUrl: "optional",
    note: MODEL_NOTE,
    byModel: true,
    options: [model("mistral-small-latest")],
  },
  gemini: {
    label: "Google Gemini (Google Search)",
    searches: true,
    canReadPages: true,
    key: "required",
    baseUrl: "optional",
    keyHint: "AIza…",
    note: "A model searches with Google and answers with its sources, and can read pages. Each use is billed as a model call.",
    byModel: true,
    options: [model("gemini-3.6-flash")],
  },
  deepseek: { label: "DeepSeek", searches: true, canReadPages: true, key: "required", baseUrl: "optional", keyHint: "sk-…" },
  ollama: { label: "Ollama web search", searches: true, canReadPages: true, key: "required", baseUrl: "optional" },
  cloudflare: {
    label: "Cloudflare Web Search",
    searches: true,
    canReadPages: false,
    key: "required",
    baseUrl: "optional",
    note: "Use an API token with Workers AI Read and AI Gateway Read.",
    options: [
      { id: "account", label: "Account ID", required: true },
      { id: "gateway", label: "AI Gateway ID", default: "default" },
      { id: "backend", label: "Search backend", default: "ceramic", choices: ["ceramic", "exa", "linkup"] },
    ],
  },
  brightdata: {
    label: "Bright Data (Google results)",
    searches: true,
    canReadPages: false,
    key: "required",
    baseUrl: "optional",
    options: [{ id: "zone", label: "SERP zone", required: true, hint: "The name of a Bright Data zone of type SERP." }],
  },
  brightdata_unlocker: {
    label: "Bright Data Web Unlocker",
    searches: false,
    canReadPages: true,
    key: "required",
    baseUrl: "optional",
    note: "Only reads pages. Bright Data bills every request.",
    options: [{ id: "zone", label: "Web Unlocker zone", required: true, hint: "The name of a Bright Data zone of type Web Unlocker." }],
  },
  crawl4ai: {
    label: "Crawl4AI",
    searches: false,
    canReadPages: true,
    key: "optional",
    baseUrl: "required",
    note: "A server you run yourself. Only reads pages.",
  },
  anysearch: {
    label: "AnySearch",
    searches: true,
    canReadPages: false,
    key: "optional",
    baseUrl: "optional",
    note: "Works without an API key; a key raises the rate limit.",
  },
  autom: { label: "Autom (Google)", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  bocha: { label: "Bocha", searches: true, canReadPages: false, key: "required", baseUrl: "optional", keyHint: "sk-…" },
  ceramic: { label: "Ceramic", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  cloro: { label: "cloro (Google)", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  outcrawl: { label: "Outcrawl", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  serpbase: { label: "SerpBase (Google)", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  serpdive: {
    label: "SERPdive",
    searches: true,
    canReadPages: false,
    key: "required",
    baseUrl: "optional",
    options: [
      {
        id: "model",
        label: "Model",
        default: "krill",
        choices: ["krill", "mako", "moby"],
        hint: "krill is the free tier; mako and moby also write an answer.",
      },
    ],
  },
  serply: { label: "Serply (Google)", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  sofya: { label: "Sofya", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  xcrawl: { label: "XCrawl (Google)", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  keenable: {
    label: "Keenable",
    searches: true,
    canReadPages: false,
    key: "optional",
    baseUrl: "optional",
    note: "Works without an API key, with a lower rate limit.",
  },
  search1api: { label: "Search1API", searches: true, canReadPages: true, key: "required", baseUrl: "optional" },
  searchinfinity: { label: "Searchinfinity (BytePlus)", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  querit: { label: "Querit", searches: true, canReadPages: true, key: "required", baseUrl: "optional" },
  tinyfish: { label: "TinyFish", searches: true, canReadPages: true, key: "required", baseUrl: "none" },
  valyu: { label: "Valyu", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  specstream: { label: "SpecStream", searches: true, canReadPages: true, key: "required", baseUrl: "optional" },
  tabstack: {
    label: "Tabstack",
    searches: true,
    canReadPages: true,
    key: "required",
    baseUrl: "optional",
    note: "Searching writes a short research report with its sources, which takes a minute or two, or up to five minutes in balanced mode.",
    options: [{ id: "mode", label: "Research mode", default: "fast", choices: ["fast", "balanced"] }],
  },
  baizhi: { label: "Baizhi", searches: true, canReadPages: false, key: "required", baseUrl: "optional" },
  zai: {
    label: "Z.ai web search",
    searches: true,
    canReadPages: false,
    key: "required",
    baseUrl: "none",
    note: "Uses a GLM Coding Plan key.",
    options: [{ id: "region", label: "Region", default: "global", choices: ["global", "china"] }],
  },
  kimi: { label: "Kimi Code web search", searches: true, canReadPages: false, key: "required", baseUrl: "optional", note: "Uses a Kimi Code Plan API key." },
  degoog: {
    label: "degoog",
    searches: true,
    canReadPages: false,
    key: "optional",
    baseUrl: "optional",
    note: "Uses the public instance at degoog.org unless you enter your own. A key is needed only if the instance asks for one.",
  },
  ninerouter: {
    label: "9router",
    searches: true,
    canReadPages: false,
    key: "optional",
    baseUrl: "required",
    note: "A gateway you run yourself. Its base URL includes /v1.",
    options: [{ id: "backend", label: "Search backend", default: "serper" }],
  },
  exa_mcp: {
    label: "Exa (free, no key)",
    searches: true,
    canReadPages: false,
    key: "none",
    baseUrl: "optional",
    note: "Exa's free search service. It has a low rate limit.",
  },
  parallel_mcp: {
    label: "Parallel (free, no key)",
    searches: true,
    canReadPages: true,
    key: "optional",
    baseUrl: "optional",
    note: "Parallel's free search service. It has a low rate limit, raised by a Parallel API key.",
  },
  duckduckgo: {
    label: "DuckDuckGo (no key)",
    searches: true,
    canReadPages: false,
    key: "none",
    baseUrl: "optional",
    note: "Reads DuckDuckGo's results page. hortus waits at least 10 seconds between searches, and pauses for 30 minutes when DuckDuckGo asks for a bot check.",
  },
} as const satisfies Record<string, WebServiceInfo>

export type WebServiceId = keyof typeof SERVICES

export const WEB_SERVICES: Record<WebServiceId, WebServiceInfo> = SERVICES

export const WEB_SERVICE_IDS = Object.keys(WEB_SERVICES) as WebServiceId[]

export const SEARCH_PREFIX = "search:"

export function webServiceOf(providerName: string): WebServiceId | null {
  if (!providerName.startsWith(SEARCH_PREFIX)) return null
  const id = providerName.slice(SEARCH_PREFIX.length)
  return Object.hasOwn(WEB_SERVICES, id) ? (id as WebServiceId) : null
}

export const keyIsOptional = (service: WebServiceInfo, baseUrl: string | null | undefined): boolean =>
  service.key === "optional" || service.key === "none" || (service.key === "self-hosted" && !!baseUrl)

export function optionValues(service: WebServiceInfo, stored: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries((service.options ?? []).map((option) => [option.id, stored?.[option.id] || option.default || ""]))
}

export const SERVICE_GROUPS = ["Search with an API key", "Answered by an AI model", "No API key needed", "Run on your own server", "Only read pages"] as const

export function serviceGroup(service: WebServiceInfo): (typeof SERVICE_GROUPS)[number] {
  if (!service.searches) return "Only read pages"
  if (service.baseUrl === "required") return "Run on your own server"
  if (service.byModel) return "Answered by an AI model"
  if (service.key === "none" || service.key === "optional") return "No API key needed"
  return "Search with an API key"
}
