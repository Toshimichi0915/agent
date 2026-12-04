export type WebServiceInfo = { label: string; canReadPages: boolean; keylessWhenSelfHosted: boolean; baseUrl: "optional" | "required" | "none"; keyHint: string }

export const WEB_SERVICES = {
  brave: { label: "Brave Search", canReadPages: false, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "BSA…" },
  tavily: { label: "Tavily", canReadPages: false, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "tvly-…" },
  exa: { label: "Exa", canReadPages: true, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "" },
  jina: { label: "Jina", canReadPages: true, keylessWhenSelfHosted: false, baseUrl: "none", keyHint: "jina_…" },
  firecrawl: { label: "Firecrawl", canReadPages: true, keylessWhenSelfHosted: true, baseUrl: "optional", keyHint: "fc-…" },
  kagi: { label: "Kagi", canReadPages: true, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "" },
  perplexity: { label: "Perplexity", canReadPages: false, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "pplx-…" },
  linkup: { label: "Linkup", canReadPages: false, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "" },
  parallel: { label: "Parallel", canReadPages: true, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "" },
  you: { label: "You.com", canReadPages: false, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "" },
  serper: { label: "Serper (Google)", canReadPages: false, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "" },
  serpapi: { label: "SerpApi (Google)", canReadPages: false, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "" },
  searchapi: { label: "SearchApi (Google)", canReadPages: false, keylessWhenSelfHosted: false, baseUrl: "optional", keyHint: "" },
  searxng: { label: "SearXNG", canReadPages: false, keylessWhenSelfHosted: true, baseUrl: "required", keyHint: "" },
} as const satisfies Record<string, WebServiceInfo>

export type WebServiceId = keyof typeof WEB_SERVICES

export const WEB_SERVICE_IDS = Object.keys(WEB_SERVICES) as WebServiceId[]

export const SEARCH_PREFIX = "search:"

export function webServiceOf(providerName: string): WebServiceId | null {
  if (!providerName.startsWith(SEARCH_PREFIX)) return null
  const id = providerName.slice(SEARCH_PREFIX.length)
  return Object.hasOwn(WEB_SERVICES, id) ? (id as WebServiceId) : null
}

export const keyIsOptional = (service: WebServiceInfo, baseUrl: string | null | undefined): boolean => service.keylessWhenSelfHosted && !!baseUrl
