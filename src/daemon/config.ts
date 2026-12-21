import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import ipaddr from "ipaddr.js"
import { z } from "zod"

import { hasControlChar, LLM_EFFORTS, MAX_MODEL_PRICE } from "../shared/llm.ts"
import { isHostedHere, REGISTRY_RE } from "../shared/services.ts"
import type { Ctx } from "./context.ts"
import { conflict, invalid } from "./errors.ts"
import { normalCidr, parseEndpoint, settingIp, zoneName } from "./net/firewall.ts"
import type { Paths } from "./paths.ts"
import { hostName, nameProblem } from "./relay/grammar.ts"

const pricePerMtok = z.number().finite().nonnegative().max(MAX_MODEL_PRICE)

const model = z.object({
  provider: z.string(),
  model: z.string(),
  effort: z.enum(LLM_EFFORTS).optional(),
  reasoning: z.boolean().optional(),
  max_tokens: z.number().int().positive().optional(),
  context_tokens: z.number().int().positive().optional(),
  usd_per_mtok: z
    .object({
      input: pricePerMtok,
      output: pricePerMtok,
      cache_read: pricePerMtok.optional(),
      cache_write: pricePerMtok.optional(),
    })
    .optional(),
})

const models = z
  .object({
    agent: model.nullable().default(null),
    subagent_fast: model.nullable().default(null),
    classifier_stage1: model.nullable().default(null),
    classifier_stage2: model.nullable().default(null),
    pi_detector: model.nullable().default(null),
  })
  .prefault({})

const MODEL_PRESET_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

const modelPreset = z.object({
  id: z.string().regex(MODEL_PRESET_ID, "A model preset id uses 1–64 letters, digits, - or _."),
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .refine((name) => !hasControlChar(name), "A model preset name can't contain line breaks or control characters."),
  description: z.string().trim().max(200).default(""),
  system_admins_only: z.boolean().default(false),
  models,
})

const cidr = z.string().refine((value) => normalCidr(value) !== null, "Write a CIDR range in full, such as 10.0.0.0/8 or 203.0.113.7/32.")
const address = z.string().refine((value) => settingIp(value) !== null, "Write an IP address such as 1.1.1.1.")
const endpoint = z
  .string()
  .refine((value) => parseEndpoint(value) !== null, "Write an IP address with an optional port, such as 10.0.0.53:5353 or [fd00::53]:5353.")

const MAX_TIMER_S = 2_147_460
export const LOCAL_EMBEDDING_PRESETS = ["embeddinggemma-300m", "multilingual-e5-small"] as const
export type LocalEmbeddingPreset = (typeof LOCAL_EMBEDDING_PRESETS)[number]
const API_BUILTIN_EMBEDDING_PROVIDERS = new Set(["openai", "google"])
const CUSTOM_EMBEDDING_PROVIDER_RE = /^[a-zA-Z0-9._-]{1,54}$/

export type DataSourceEmbeddingConfig = {
  mode: "local" | "api" | "off"
  model: string | null
  provider: string | null
  endpoint: string | null
  idle_unload_min: number
  auto_download: boolean
  min_cosine: number | null
  dimensions: number | null
}

const dataSourceEmbeddingSchema = z
  .unknown()
  .optional()
  .transform((raw, issue): DataSourceEmbeddingConfig => {
    if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
      issue.addIssue({ code: "custom", message: "data_source_search.embedding must be an object." })
      return z.NEVER
    }
    const obj = (raw ?? {}) as Record<string, unknown>
    const mode = obj.mode === undefined ? "local" : obj.mode
    if (mode !== "local" && mode !== "api" && mode !== "off") {
      issue.addIssue({ code: "custom", path: ["mode"], message: 'data_source_search.embedding.mode must be "local", "api" or "off".' })
      return z.NEVER
    }
    if (mode === "off") {
      return {
        mode: "off",
        model: typeof obj.model === "string" ? obj.model : null,
        provider: typeof obj.provider === "string" ? obj.provider : null,
        endpoint: typeof obj.endpoint === "string" ? obj.endpoint : null,
        idle_unload_min:
          typeof obj.idle_unload_min === "number" && Number.isInteger(obj.idle_unload_min) && obj.idle_unload_min >= 0 ? obj.idle_unload_min : 15,
        auto_download: typeof obj.auto_download === "boolean" ? obj.auto_download : true,
        min_cosine: typeof obj.min_cosine === "number" && Number.isFinite(obj.min_cosine) ? obj.min_cosine : null,
        dimensions: typeof obj.dimensions === "number" && Number.isInteger(obj.dimensions) ? obj.dimensions : null,
      }
    }
    const minCosine = obj.min_cosine === undefined ? null : obj.min_cosine
    if (minCosine !== null && (typeof minCosine !== "number" || !Number.isFinite(minCosine) || minCosine <= 0 || minCosine >= 1)) {
      issue.addIssue({
        code: "custom",
        path: ["min_cosine"],
        message: "data_source_search.embedding.min_cosine must be a number strictly between 0 and 1, or null.",
      })
      return z.NEVER
    }
    if (mode === "local") {
      const model = obj.model === undefined ? "embeddinggemma-300m" : obj.model
      if (typeof model !== "string" || !(LOCAL_EMBEDDING_PRESETS as readonly string[]).includes(model)) {
        issue.addIssue({
          code: "custom",
          path: ["model"],
          message: `Local embedding model must be one of: ${LOCAL_EMBEDDING_PRESETS.join(", ")}.`,
        })
        return z.NEVER
      }
      const provider = obj.provider === undefined ? null : obj.provider
      if (provider !== null) {
        issue.addIssue({ code: "custom", path: ["provider"], message: 'data_source_search.embedding.provider must be null when mode is "local".' })
        return z.NEVER
      }
      const endpoint = obj.endpoint === undefined ? null : obj.endpoint
      if (endpoint !== null) {
        issue.addIssue({ code: "custom", path: ["endpoint"], message: 'data_source_search.embedding.endpoint must be null when mode is "local".' })
        return z.NEVER
      }
      const autoDownload = obj.auto_download === undefined ? true : obj.auto_download
      if (typeof autoDownload !== "boolean") {
        issue.addIssue({ code: "custom", path: ["auto_download"], message: "data_source_search.embedding.auto_download must be true or false." })
        return z.NEVER
      }
      const dimensions = obj.dimensions === undefined ? null : obj.dimensions
      if (dimensions !== null) {
        issue.addIssue({ code: "custom", path: ["dimensions"], message: 'data_source_search.embedding.dimensions must be null when mode is "local".' })
        return z.NEVER
      }
      const idleUnloadMin = obj.idle_unload_min === undefined ? 15 : obj.idle_unload_min
      if (typeof idleUnloadMin !== "number" || !Number.isInteger(idleUnloadMin) || idleUnloadMin < 0 || idleUnloadMin > Math.floor(MAX_TIMER_S / 60)) {
        issue.addIssue({ code: "custom", path: ["idle_unload_min"], message: "data_source_search.embedding.idle_unload_min must be a whole number >= 0." })
        return z.NEVER
      }
      return {
        mode: "local",
        model,
        provider: null,
        endpoint: null,
        idle_unload_min: idleUnloadMin,
        auto_download: autoDownload,
        min_cosine: minCosine,
        dimensions: null,
      }
    }

    const model = obj.model
    if (typeof model !== "string" || !model.trim() || hasControlChar(model)) {
      issue.addIssue({ code: "custom", path: ["model"], message: 'data_source_search.embedding.model is required when mode is "api".' })
      return z.NEVER
    }
    const endpoint = obj.endpoint === undefined ? null : obj.endpoint
    if (endpoint !== null) {
      if (typeof endpoint !== "string" || !endpoint.trim() || hasControlChar(endpoint)) {
        issue.addIssue({ code: "custom", path: ["endpoint"], message: "data_source_search.embedding.endpoint must be an http:// or https:// URL, or null." })
        return z.NEVER
      }
      const parsed = URL.parse(endpoint.trim())
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
        issue.addIssue({ code: "custom", path: ["endpoint"], message: "data_source_search.embedding.endpoint must start with http:// or https://." })
        return z.NEVER
      }
      if (parsed.username || parsed.password) {
        issue.addIssue({ code: "custom", path: ["endpoint"], message: "data_source_search.embedding.endpoint can't include a username or password." })
        return z.NEVER
      }
    }
    const provider = obj.provider === undefined ? null : obj.provider
    if (endpoint === null) {
      if (typeof provider !== "string" || !API_BUILTIN_EMBEDDING_PROVIDERS.has(provider)) {
        issue.addIssue({
          code: "custom",
          path: ["provider"],
          message: 'When data_source_search.embedding.endpoint is null, provider must be "openai" or "google".',
        })
        return z.NEVER
      }
    } else if (provider !== null && (typeof provider !== "string" || !CUSTOM_EMBEDDING_PROVIDER_RE.test(provider))) {
      issue.addIssue({
        code: "custom",
        path: ["provider"],
        message: 'Custom embedding endpoint provider must be null or match [a-zA-Z0-9._-]+ (without an "embedding:" prefix).',
      })
      return z.NEVER
    }
    const dimensions = obj.dimensions === undefined ? null : obj.dimensions
    if (dimensions !== null && (typeof dimensions !== "number" || !Number.isInteger(dimensions) || dimensions < 64 || dimensions > 4096)) {
      issue.addIssue({
        code: "custom",
        path: ["dimensions"],
        message: "data_source_search.embedding.dimensions must be a whole number from 64 to 4096, or null.",
      })
      return z.NEVER
    }
    return {
      mode: "api",
      model: model.trim(),
      provider,
      endpoint: typeof endpoint === "string" ? endpoint.trim() : null,
      idle_unload_min: 15,
      auto_download: false,
      min_cosine: minCosine,
      dimensions,
    }
  })

export function baseDomain(value: string): string | null {
  const name = value.toLowerCase()
  if (ipaddr.isValid(name.replace(/^\[|\]$/g, ""))) return null
  return /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name) && name.length <= 253 ? name : null
}
const LISTEN = /^(\[[0-9a-fA-F:.]+\]|[^\s:[\]]+):\d{1,5}$/
const listenAddress = (value: string) => LISTEN.test(value) && splitHostPort(value, 0) !== null

export function splitHostPort(value: string, defaultPort: number): { host: string; port: number } | null {
  const match = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(value) ?? /^([^\s:[\]]+)(?::(\d{1,5}))?$/.exec(value)
  if (match) {
    const port = match[2] === undefined ? defaultPort : Number(match[2])
    return port <= 65535 ? { host: match[1]!, port } : null
  }
  return ipaddr.IPv6.isValid(value) ? { host: value, port: defaultPort } : null
}

export function isLoopback(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "")
  return bare === "localhost" || (ipaddr.isValid(bare) && ipaddr.process(bare).range() === "loopback")
}

export const cidrRule = z.object({
  cidr,
  ports: z
    .array(z.number().int().min(1).max(65535))
    .min(1, "List at least one port, or leave ports out to allow every port.")
    .refine((ports) => !ports.includes(53), "Port 53 can't be opened: DNS always goes through hortus's own resolver.")
    .optional(),
})

const registry = z
  .string()
  .refine((value) => REGISTRY_RE.test(value), "Write a registry host in lowercase with an optional port, such as ghcr.io or registry.example.com:5000.")
const registryPath = z
  .string()
  .refine(
    (value) => value === value.toLowerCase() && REGISTRY_RE.test(value.split("/")[0]!) && !/[\s"\\]|:\/\/|\/$/.test(value),
    "Write a registry in lowercase without https://, such as ghcr.io or registry.example.com:5000/mirror.",
  )

export const withLegacyModels = (raw: unknown) => {
  if (raw && typeof raw === "object" && "active_model_preset" in raw && !("default_model_preset" in raw)) {
    const { active_model_preset: active, ...rest } = raw as Record<string, unknown>
    raw = { ...rest, default_model_preset: active }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("models" in raw) || "model_presets" in raw) return raw
  const { models: legacy, ...rest } = raw as Record<string, unknown>
  return { ...rest, model_presets: [{ id: "default", name: "Default", models: legacy }], default_model_preset: "default" }
}

export const relayTarget = z.object({
  endpoint: z
    .string()
    .toLowerCase()
    .refine(
      (value) => {
        const at = splitHostPort(value, 443)
        return !!at && at.port > 0 && hostName.safeParse(at.host).success
      },
      {
        error:
          "relay.endpoint must be the relay's host name with an optional port, such as relay.example.net or relay.example.net:8443, not an IP address or a URL.",
        abort: true,
      },
    )
    .nullable()
    .default(null),
  ca_bundle: z.string().nullable().default(null),
  spki_pin: z
    .string()
    .toLowerCase()
    .regex(/^[0-9a-f]{64}$/, "relay.spki_pin must be the SHA-256 of the Relay's public key, written as 64 hexadecimal digits.")
    .nullable()
    .default(null),
})
export type RelayTarget = z.output<typeof relayTarget>

const relay = z
  .object({
    enabled: z.boolean().default(false),
    ...relayTarget.shape,
    allow_private_endpoint: z.boolean().default(false),
    ssh_enabled: z.boolean().default(true),
    l7_public_edge: z.boolean().default(true),
    acme: z
      .object({
        directory_url: z
          .url({ protocol: /^https$/, error: "relay.acme.directory_url must be the https:// address of a certificate authority's ACME directory." })
          .default("https://acme-v02.api.letsencrypt.org/directory"),
        ca_bundle: z.string().nullable().default(null),
        prefer_dns01_wildcard: z.boolean().default(true),
      })
      .prefault({}),
  })
  .prefault({})

function relayProblem(config: { relay: z.output<typeof relay>; console: { base_url: string }; web: { base_domain: string | null } }): string | null {
  if (!config.relay.enabled) return null
  if (!config.relay.endpoint) return "Set relay.endpoint to the Relay's host name before turning the Relay on."
  const { protocol, port, hostname } = new URL(config.console.base_url)
  if (protocol !== "https:" || port || !hostName.safeParse(hostname).success) {
    return "With a Relay, console.base_url must be an https:// address with a host name and without a port, such as https://hortus.example.net."
  }
  const web = config.web.base_domain
  if (web && !hostName.safeParse(web).success) return "With a Relay, the last part of web.base_domain can't be a number. Use a domain such as apps.example.net."
  return nameProblem({ relay: splitHostPort(config.relay.endpoint, 443)!.host, console: hostname, web })
}

export const configSchema = z
  .object({
    console: z
      .object({
        listen: z.string().refine(listenAddress, "console.listen must look like 127.0.0.1:7443 or [::1]:7443.").default("127.0.0.1:7443"),
        base_url: z.url({ protocol: /^https?$/, error: "console.base_url must start with http:// or https://.", abort: true }).default("http://localhost:7443"),
        tls: z.object({ cert: z.string(), key: z.string() }).nullable().default(null),
        trust_proxy: z.boolean().default(false),
      })
      .prefault({}),
    ssh: z
      .object({
        listen: z
          .string()
          .refine(listenAddress, "ssh.listen must look like 127.0.0.1:2222 or [::]:2222, or be null to turn SSH off.")
          .nullable()
          .default("127.0.0.1:2222"),
        public_host: z
          .string()
          .refine(
            (value) => (splitHostPort(value, 22)?.port ?? 0) > 0,
            "ssh.public_host must be a host name or address with an optional port, such as ssh.example.com:2222.",
          )
          .nullable()
          .default(null),
        proxy_protocol: z.boolean().default(false),
        keepalive_interval_s: z.number().int().positive().max(MAX_TIMER_S).default(30),
        keepalive_count_max: z.number().int().nonnegative().default(3),
      })
      .refine((ssh) => !ssh.proxy_protocol || (ssh.listen !== null && isLoopback(splitHostPort(ssh.listen, 22)?.host ?? "")), {
        message:
          "ssh.proxy_protocol only works when ssh.listen is a loopback address such as 127.0.0.1:2222, because only a proxy on this machine may send PROXY headers.",
        path: ["proxy_protocol"],
      })
      .prefault({}),
    web: z
      .object({
        base_domain: z
          .string()
          .transform((value, issue) => {
            const name = baseDomain(value)
            if (name) return name
            issue.addIssue({
              code: "custom",
              message:
                "web.base_domain must be a domain name such as apps.example.net or localhost, without a scheme, port, path or IP address, or null to turn web hosting off.",
            })
            return z.NEVER
          })
          .nullable()
          .default(null),
        max_sites_per_workspace: z.number().int().positive().max(100).default(5),
        max_conns_per_site: z.number().int().positive().default(128),
        max_request_body_mb: z.number().int().positive().default(25),
        request_timeout_s: z.number().int().positive().max(MAX_TIMER_S).default(60),
        stream_idle_timeout_s: z.number().int().positive().max(MAX_TIMER_S).default(300),
        public_rate_limit_rpm: z.number().int().positive().default(600),
        public_max_conns_per_ip: z.number().int().positive().default(48),
        public_max_stream_min: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMER_S / 60)
          .default(60),
      })
      .prefault({}),
    services: z
      .object({
        enabled: z.boolean().default(true),
        max_services_per_workspace: z.number().int().min(1).max(16).default(8),
        max_volumes_per_workspace: z.number().int().min(1).max(64).default(16),
        pull_timeout_s: z.number().int().min(30).max(1800).default(300),
        allowed_registries: z
          .array(registry)
          .min(1, "List at least one registry in services.allowed_registries, or use null to allow every public registry.")
          .nullable()
          .default(null),
      })
      .prefault({}),
    containers: z
      .object({
        execution_podman_enabled: z.boolean().default(true),
        registry_cache_enabled: z.boolean().default(true),
        registry_cache_max_mb: z.number().int().min(256).default(4096),
        max_blob_mb: z.number().int().min(64).default(2048),
        registry_mirrors: z.array(z.object({ prefix: registryPath, location: registryPath, insecure: z.boolean().default(false) })).default([]),
      })
      .refine((containers) => containers.max_blob_mb <= containers.registry_cache_max_mb, {
        message: "containers.max_blob_mb can't be larger than containers.registry_cache_max_mb.",
        path: ["max_blob_mb"],
      })
      .prefault({}),
    model_presets: z
      .array(modelPreset)
      .min(1, "model_presets needs at least one preset.")
      .prefault([{ id: "default", name: "Default" }]),
    default_model_preset: z.string().default("default"),
    search: z
      .object({
        max_results: z.number().int().positive().default(10),
      })
      .prefault({}),
    data_source_search: z
      .object({
        embedding: dataSourceEmbeddingSchema,
      })
      .prefault({}),
    vm: z
      .object({
        cpus: z.number().int().positive().default(2),
        mem_mb: z.number().int().positive().default(4096),
        scratch_mb: z.number().int().positive().default(16384),
        max_concurrent: z.number().int().positive().default(8),
        max_login: z.number().int().positive().default(2),
        max_inspect: z.number().int().positive().default(2),
        inspect_idle_timeout_s: z.number().int().positive().max(MAX_TIMER_S).default(60),
        idle_timeout_min: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMER_S / 60)
          .default(15),
        max_shell: z.number().int().positive().default(4),
        shell_idle_timeout_min: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMER_S / 60)
          .default(10),
        max_web: z.number().int().positive().default(4),
        web_cpus: z.number().int().positive().default(2),
        web_mem_mb: z.number().int().positive().default(2048),
        web_scratch_mb: z.number().int().positive().default(4096),
        max_service: z.number().int().positive().default(4),
        service_cpus: z.number().int().positive().default(2),
        service_mem_mb: z.number().int().min(512).default(2048),
        service_scratch_mb: z.number().int().min(2048).default(8192),
        service_disk_mb: z.number().int().min(2048).default(16384),
        max_check: z.number().int().positive().default(8),
        check_cpus: z.number().int().positive().default(1),
        check_mem_mb: z.number().int().positive().default(1024),
        check_scratch_mb: z.number().int().positive().default(4096),
        check_idle_timeout_min: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMER_S / 60)
          .default(10),
        check_max_lifetime_hours: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMER_S / 3600)
          .default(24),
        boot_timeout_s: z.number().int().positive().max(MAX_TIMER_S).default(60),
        image_dir: z.string().default("~/.hortus/images/current"),
      })
      .prefault({}),
    workspaces: z
      .object({
        root_dir: z.string().default("~/.hortus/workspaces"),
        default_quota_mb: z.number().int().positive().default(10240),
        min_free_disk_mb: z.number().int().nonnegative().default(4096),
        max_upload_mb: z.number().int().positive().default(50),
      })
      .prefault({}),
    network: z
      .object({
        dns_resolvers: z.array(address).min(1).default(["1.1.1.1", "8.8.8.8"]),
        internal_dns_zones: z
          .array(z.object({ zone: z.string().refine((value) => zoneName(value) !== null, "Write a DNS zone such as corp.internal."), resolver: endpoint }))
          .default([]),
        egress_deny_cidrs: z.array(cidr).default([]),
        egress_allow_cidrs: z.array(cidrRule).default([]),
      })
      .prefault({}),
    integrations: z
      .object({
        sync_interval_s: z.number().int().positive().max(MAX_TIMER_S).default(300),
        poll_interval_s: z.number().int().positive().max(MAX_TIMER_S).default(15),
        backfill_days: z.number().int().positive().default(30),
      })
      .prefault({}),
    subagents: z
      .object({
        enabled: z.boolean().default(true),
        max_concurrent_per_session: z.number().int().min(1).max(16).default(4),
        default_max_turns: z.number().int().min(1).max(500).default(15),
        max_turns_per_run: z.number().int().min(1).max(500).default(30),
        max_total_turns_per_run: z.number().int().min(1).max(2000).default(60),
        max_background_runtime_min: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMER_S / 60)
          .default(30),
      })
      .refine((s) => s.default_max_turns <= s.max_turns_per_run && s.max_turns_per_run <= s.max_total_turns_per_run, {
        message: "Subagent step limits must satisfy default_max_turns <= max_turns_per_run <= max_total_turns_per_run.",
      })
      .prefault({}),
    schedules: z.object({ tick_s: z.number().int().positive().max(MAX_TIMER_S).default(20) }).prefault({}),
    limits: z
      .object({
        global_daily_usd: z.number().positive().default(100),
        default_workspace_daily_usd: z.number().positive().default(100),
        default_session_usd: z.number().positive().default(25),
        default_plan_timeout_min: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMER_S / 60)
          .default(60),
        default_execution_timeout_min: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMER_S / 60)
          .default(120),
        min_schedule_interval_min: z.number().int().positive().default(5),
        min_check_interval_min: z.number().int().positive().default(1),
        inactive_session_close_days: z.number().int().positive().default(7),
        max_personal_workspaces_per_user: z.number().int().nonnegative().default(5),
      })
      .prefault({}),
    instructions: z
      .object({
        max_read_kb: z.number().int().positive().default(256),
        max_file_kb: z.number().int().positive().default(32),
        max_total_kb: z.number().int().positive().default(64),
        skill_max_count: z.number().int().positive().default(50),
        skill_catalog_kb: z.number().int().positive().default(16),
        skill_body_kb: z.number().int().positive().default(32),
        max_depth1_dirs: z.number().int().positive().default(200),
        max_entries_per_skill_dir: z.number().int().positive().default(200),
        max_personal_skills_per_user: z.number().int().positive().default(100),
      })
      .prefault({})
      .refine((limits) => limits.max_read_kb >= limits.max_file_kb, { message: "max_read_kb must be at least max_file_kb.", path: ["max_read_kb"] })
      .refine((limits) => limits.max_read_kb >= limits.skill_body_kb, { message: "max_read_kb must be at least skill_body_kb.", path: ["max_read_kb"] })
      .refine((limits) => limits.max_total_kb >= limits.max_file_kb, { message: "max_total_kb must be at least max_file_kb.", path: ["max_total_kb"] }),
    relay,
  })
  .refine((config) => !config.web.base_domain || !new URL(config.console.base_url).hostname.toLowerCase().endsWith(`.${config.web.base_domain}`), {
    message:
      "console.base_url can't be under web.base_domain, because web apps would then share the Console's address. Use a sibling domain, such as hortus.example.net for the Console and apps.example.net for web apps.",
    path: ["web", "base_domain"],
  })
  .refine(
    (config) => {
      const emb = config.data_source_search.embedding
      return emb.mode !== "api" || !emb.endpoint || !isHostedHere(new URL(emb.endpoint).hostname, config.web.base_domain)
    },
    {
      message: "data_source_search.embedding.endpoint can't point at a container service, at a host under web.base_domain, or at an address in 198.18.0.0/15.",
      path: ["data_source_search", "embedding", "endpoint"],
    },
  )
  .refine((config) => config.containers.registry_mirrors.every((mirror) => !isHostedHere(mirror.location.split("/")[0]!, config.web.base_domain)), {
    message: "containers.registry_mirrors can't point at a service or web app of this server, or at an address in 198.18.0.0/15.",
    path: ["containers", "registry_mirrors"],
  })
  .refine((config) => new Set(config.model_presets.map((preset) => preset.id)).size === config.model_presets.length, {
    message: "Each model preset needs its own id.",
    path: ["model_presets"],
  })
  .refine((config) => new Set(config.model_presets.map((preset) => preset.name.toLowerCase())).size === config.model_presets.length, {
    message: "Each model preset needs its own name.",
    path: ["model_presets"],
  })
  .refine((config) => config.model_presets.some((preset) => preset.id === config.default_model_preset), {
    message: "default_model_preset must be the id of one of the model_presets.",
    path: ["default_model_preset"],
  })
  .superRefine((config, issue) => {
    const message = relayProblem(config)
    if (message) issue.addIssue({ code: "custom", message, path: ["relay"] })
  })

export type Config = z.infer<typeof configSchema>

export function loadConfig(paths: Paths): Config {
  if (!existsSync(paths.config)) {
    const config = configSchema.parse({})
    saveConfig(paths, config)
    return config
  }
  return readConfig(paths, (problem, cause) => new Error(`${paths.config} can't be used:\n${problem}`, { cause }))
}

function readConfig(paths: Paths, refuse: (problem: string, cause: unknown) => Error): Config {
  try {
    return configSchema.parse(withLegacyModels(JSON.parse(readFileSync(paths.config, "utf8"))))
  } catch (error) {
    throw refuse(error instanceof z.ZodError ? z.prettifyError(error) : (error as Error).message, error)
  }
}

function saveConfig(paths: Paths, config: Config): void {
  const tmp = `${paths.config}.${process.pid}.tmp`
  const fd = openSync(tmp, "w", 0o600)
  try {
    writeSync(fd, JSON.stringify(config, null, 2) + "\n")
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, paths.config)
}

export type ConfigChange = (config: Config) => void

function checkedEdit(config: Config, change: ConfigChange, refuse: (problem: string) => Error): Config {
  change(config)
  const result = configSchema.safeParse(config)
  if (!result.success) throw refuse(result.error.issues.map((issue) => issue.message).join(" "))
  return result.data
}

export const savedConfig = (paths: Paths): Config =>
  readConfig(paths, (problem) => conflict(`${paths.config} has a mistake in it. Correct the file and try again. ${problem}`))

export function editedConfig(paths: Paths, change: ConfigChange): Config {
  const config = readConfig(paths, (problem) =>
    conflict(`Nothing was saved, because ${paths.config} has a mistake in it. Correct the file and try again. ${problem}`),
  )
  return checkedEdit(config, change, (problem) =>
    conflict(`Nothing was saved in ${paths.config}, because this change doesn't fit what it says now. Correct the file and try again. ${problem}`),
  )
}

export const editConfigFile = (paths: Paths, change: ConfigChange): void => saveConfig(paths, editedConfig(paths, change))

export const checkEdit = ({ config }: Pick<Ctx, "config">, change: ConfigChange): Config => checkedEdit(structuredClone(config), change, invalid)

export function editConfig(ctx: Pick<Ctx, "paths" | "config">, change: ConfigChange): void {
  checkEdit(ctx, change)
  if (!existsSync(ctx.paths.config)) saveConfig(ctx.paths, ctx.config)
  editConfigFile(ctx.paths, change)
  change(ctx.config)
}

export function changedSettings<T extends object>(running: T, next: Partial<T>): Partial<T> {
  return Object.fromEntries(Object.entries(next).filter(([key, value]) => !isDeepStrictEqual(value, running[key as keyof T]))) as Partial<T>
}
