import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs"
import ipaddr from "ipaddr.js"
import { z } from "zod"

import { hasControlChar, LLM_EFFORTS, MAX_MODEL_PRICE } from "../shared/llm.ts"
import { normalCidr, parseEndpoint, settingIp, zoneName } from "./net/firewall.ts"
import type { Paths } from "./paths.ts"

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

export const withLegacyModels = (raw: unknown) => {
  if (raw && typeof raw === "object" && "active_model_preset" in raw && !("default_model_preset" in raw)) {
    const { active_model_preset: active, ...rest } = raw as Record<string, unknown>
    raw = { ...rest, default_model_preset: active }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("models" in raw) || "model_presets" in raw) return raw
  const { models: legacy, ...rest } = raw as Record<string, unknown>
  return { ...rest, model_presets: [{ id: "default", name: "Default", models: legacy }], default_model_preset: "default" }
}

export const configSchema = z
  .object({
    console: z
      .object({
        listen: z.string().refine(listenAddress, "console.listen must look like 127.0.0.1:7443 or [::1]:7443.").default("127.0.0.1:7443"),
        base_url: z.url({ protocol: /^https?$/, error: "console.base_url must start with http:// or https://." }).default("http://localhost:7443"),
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
    vm: z
      .object({
        cpus: z.number().int().positive().default(2),
        mem_mb: z.number().int().positive().default(4096),
        scratch_mb: z.number().int().positive().default(8192),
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
  })
  .refine((config) => !config.web.base_domain || !new URL(config.console.base_url).hostname.toLowerCase().endsWith(`.${config.web.base_domain}`), {
    message:
      "console.base_url can't be under web.base_domain, because web apps would then share the Console's address. Use a sibling domain, such as hortus.example.net for the Console and apps.example.net for web apps.",
    path: ["web", "base_domain"],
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

export type Config = z.infer<typeof configSchema>

export function loadConfig(paths: Paths): Config {
  if (!existsSync(paths.config)) {
    const config = configSchema.parse({})
    saveConfig(paths, config)
    return config
  }
  try {
    return configSchema.parse(withLegacyModels(JSON.parse(readFileSync(paths.config, "utf8"))))
  } catch (error) {
    throw new Error(`${paths.config} can't be used:\n${error instanceof z.ZodError ? z.prettifyError(error) : (error as Error).message}`, { cause: error })
  }
}

export function saveConfig(paths: Paths, config: Config): void {
  const tmp = `${paths.config}.tmp`
  const fd = openSync(tmp, "w", 0o600)
  try {
    writeSync(fd, JSON.stringify(config, null, 2) + "\n")
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, paths.config)
}
