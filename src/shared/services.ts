import type { EnvVar, ID, ServiceMount, ServiceSpec } from "./model.ts"
import { SUBDOMAIN_RE } from "./web.ts"

export const SERVICE_DOMAIN = "service.hortus"
export const MAX_PORTS = 8
export const MIN_SERVICE_MEMORY_MB = 64
export const MIN_STOP_GRACE_S = 5
export const MAX_STOP_GRACE_S = 60
export const DEFAULT_STOP_GRACE_S = 10
const RESERVED_MEMORY_MB = 256
const MAX_IMAGE_BYTES = 512
const MAX_ENV_BYTES = 8192
const MAX_HEALTHCHECK_BYTES = 1024
const VOLUME_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
export const REGISTRY_RE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?(:\d{1,5})?$/
const REPOSITORY_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::\w[\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/
const TRANSPORT_RE = /^(dir|oci|oci-archive|docker-archive|docker-daemon|containers-storage):/i
const RESERVED_PATHS = ["/proc", "/sys", "/dev", "/run/hortus-secrets", "/run/hortus-podman", "/mnt/services", "/mnt/scratch"]

const bytes = (text: string) => new TextEncoder().encode(text).length

export const serviceHost = (name: string) => `${name}.${SERVICE_DOMAIN}`
export const serviceAddresses = (spec: Pick<ServiceSpec, "name" | "ports">) => spec.ports.map((port) => `${serviceHost(spec.name)}:${port}`)
export const maxServiceMemory = (sandboxMb: number) => sandboxMb - RESERVED_MEMORY_MB
export const filledEnv = (env: EnvVar[]) => env.filter((entry) => entry.key || entry.value)

export function parseArgs(text: string): string[] | null {
  const args: string[] = []
  let current: string | null = null
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quote) {
      if (c === quote) quote = null
      else if (c === "\\" && quote === '"' && /["\\$`]/.test(text[i + 1] ?? "")) current += text[++i]!
      else current += c
    } else if (c === "'" || c === '"') {
      quote = c
      current ??= ""
    } else if (/\s/.test(c)) {
      if (current !== null) args.push(current)
      current = null
    } else {
      current ??= ""
      if (c === "\\") {
        if (i + 1 >= text.length) return null
        current += text[++i]!
      } else current += c
    }
  }
  if (quote) return null
  if (current !== null) args.push(current)
  return args
}

export const quoteArgs = (args: string[]) => args.map((arg) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)).join(" ")

function argsProblem(text: string, maxCount: number, maxBytes: number): string | null {
  if (!text.trim()) return null
  if (text.includes("\0")) return "It can't contain a NUL byte."
  const args = parseArgs(text)
  if (!args) return "A quote isn't closed, or it ends with a \\."
  if (args.length > maxCount) return `Use at most ${maxCount} arguments.`
  return bytes(JSON.stringify(args)) > maxBytes ? `Use at most ${maxBytes / 1024} KB.` : null
}

export function imageParts(image: string): { registry: string; path: string } {
  const [first = "", ...rest] = image.trim().split("/")
  const named = rest.length > 0 && (/[.:]/.test(first) || first.toLowerCase() === "localhost")
  const host = named ? first.toLowerCase() : "docker.io"
  const registry = host === "index.docker.io" || host === "registry-1.docker.io" ? "docker.io" : host
  const path = named ? rest : [first, ...rest]
  return { registry, path: (registry === "docker.io" && path.length === 1 ? ["library", ...path] : path).join("/") }
}

export function fullImage(image: string): string {
  const { registry, path } = imageParts(image)
  return `${registry}/${path}`
}

export function isHostedHere(registry: string, baseDomain: string | null): boolean {
  const host = registry.toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "")
  const under = (domain: string) => host === domain || host.endsWith(`.${domain}`)
  return /^198\.1[89]\.\d+\.\d+$/.test(host) || under(SERVICE_DOMAIN) || (!!baseDomain && under(baseDomain))
}

type ImageRules = { allowedRegistries: string[] | null; baseDomain: string | null }

export function imageProblem(raw: string, rules: ImageRules): string | null {
  const image = raw.trim()
  if (!image) return "Enter an image, such as postgres:17."
  if (/\s/.test(image) || image.includes("\0")) return "The image can't contain spaces or line breaks."
  if (bytes(image) > MAX_IMAGE_BYTES) return `Use at most ${MAX_IMAGE_BYTES} characters.`
  if (image.startsWith("-")) return "The image can't start with -."
  if (image.includes("://") || TRANSPORT_RE.test(image)) return "Enter just the image, such as ghcr.io/acme/db:1, without https:// or docker://."
  const { registry, path } = imageParts(image)
  if (!REGISTRY_RE.test(registry) || !REPOSITORY_RE.test(path)) return "That isn't a valid image. Use lowercase, with an optional :tag, such as postgres:17."
  if (isHostedHere(registry, rules.baseDomain))
    return `Images can't come from ${registry}, because this hortus server uses that name or address for its own services or web apps.`
  const allowed = rules.allowedRegistries
  if (allowed && !allowed.includes(registry)) return `Images from ${registry} aren't allowed on this server. Allowed: ${allowed.join(", ")}.`
  return null
}

const REGISTRY_KEYS = "It needs REGISTRY_USERNAME and REGISTRY_PASSWORD, or DOCKER_AUTH_CONFIG."

export const registryKeysProblem = (keys: string[]) =>
  keys.includes("DOCKER_AUTH_CONFIG") || (keys.includes("REGISTRY_USERNAME") && keys.includes("REGISTRY_PASSWORD")) ? null : REGISTRY_KEYS

export function mountPathProblem(path: string): string | null {
  if (!path) return "Enter where the service keeps its data, such as /data."
  if (!path.startsWith("/")) return "Start with /, such as /data."
  if (path.length < 2) return "Use a folder, not the whole container."
  if (bytes(path) > 1024) return "Use at most 1,024 characters."
  // eslint-disable-next-line no-control-regex
  if (/[\\:,\u0000-\u001f\u007f]/.test(path)) return "Don't use \\, :, commas or control characters."
  if (path.endsWith("/") || path.includes("//")) return "Remove the extra /."
  if (path.split("/").some((part) => part === "." || part === "..")) return "Don't use . or .. in the path."
  const taken = RESERVED_PATHS.find((reserved) => path === reserved || path.startsWith(`${reserved}/`))
  return taken ? `${taken} is used by the system. Choose another folder.` : null
}

export type ServiceContext = {
  serviceId?: ID
  rules: ImageRules & { maxVolumes: number; maxMemoryMb: number }
  services: { id: ID; name: string; mounts: ServiceMount[] }[]
  volumes: { id: ID; name: string }[]
  credentials: { id: ID; name: string; keys: string[] }[]
  switchedOffFrom?: Pick<ServiceSpec, "image" | "memoryMb">
}

export function mountProblems(mounts: ServiceMount[], i: number, context: ServiceContext): { volume?: string; path?: string } {
  const mount = mounts[i]!
  const others = mounts.filter((_, j) => j !== i)
  const path = mount.mountPath.trim()
  const out: { volume?: string; path?: string } = {}
  if (mount.volumeId) {
    const volume = context.volumes.find((v) => v.id === mount.volumeId)
    if (!volume) out.volume = "This volume no longer exists."
    else if (others.some((other) => other.volumeId === mount.volumeId)) out.volume = "Add each volume only once."
    else if (!mount.readOnly) {
      const writer = context.services.find((s) => s.id !== context.serviceId && s.mounts.some((m) => m.volumeId === mount.volumeId && !m.readOnly))
      if (writer) out.volume = `${writer.name} already writes to ${volume.name}. Make it read-only here, or pick another volume.`
    }
  } else {
    const name = mount.newName.trim()
    if (!name) out.volume = "Enter a name for the new volume."
    else if (!VOLUME_NAME_RE.test(name)) out.volume = "Use lowercase letters, digits, dots, - and _, at most 64, starting with a letter or digit."
    else if (context.volumes.some((v) => v.name === name)) out.volume = `A volume named ${name} already exists. Pick it from the list, or use another name.`
    else if (others.some((other) => !other.volumeId && other.newName.trim() === name)) out.volume = "Another new volume here has the same name."
    else if (mount.readOnly) out.volume = "A new volume is empty, so this service has to be able to write to it. Turn off read-only."
  }
  const bad = mountPathProblem(path) ?? (others.some((other) => other.mountPath.trim() === path) ? "Each volume needs its own folder." : null)
  if (bad) out.path = bad
  return out
}

export function envProblem({ env, credentialIds }: Pick<ServiceSpec, "env" | "credentialIds">, context: ServiceContext): { row?: number; text: string } | null {
  const seen = new Set<string>()
  for (const [row, { key, value }] of env.entries()) {
    if (!key && !value) continue
    if (!key) return { row, text: "Every variable needs a name." }
    if (!ENV_KEY_RE.test(key)) return { row, text: `${key} isn't a valid name. Use letters, digits and _, not starting with a digit.` }
    if (value.includes("\0")) return { row, text: `The value of ${key} can't contain a NUL byte.` }
    if (seen.has(key)) return { row, text: `${key} is listed twice.` }
    seen.add(key)
    const owner = context.credentials.find((credential) => credentialIds.includes(credential.id) && credential.keys.includes(key))
    if (owner) return { row, text: `The credential ${owner.name} already sets ${key}. Remove it from one of them.` }
  }
  const size = bytes(JSON.stringify(Object.fromEntries(env.map((e) => [e.key, e.value]))))
  return size > MAX_ENV_BYTES ? { text: "All variables together can be at most 8 KB." } : null
}

function portsProblem(ports: number[]): string | undefined {
  if (ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) return "Enter ports from 1 to 65535, separated by commas."
  if (new Set(ports).size !== ports.length) return "A port is listed twice."
  return ports.length > MAX_PORTS ? `Use at most ${MAX_PORTS} ports.` : undefined
}

function credentialsProblem(ids: ID[], credentials: ServiceContext["credentials"]): string | undefined {
  if (ids.some((id) => !credentials.some((c) => c.id === id))) return "A credential is no longer available in this workspace. Untick it."
  const chosen = credentials.filter((c) => ids.includes(c.id))
  const keys = chosen.flatMap((c) => [...new Set(c.keys)])
  const clash = keys.find((key, i) => keys.indexOf(key) !== i)
  return clash ? `Two of these credentials set ${clash}. Untick one of them.` : undefined
}

function registryProblem(id: ID | null, credentials: ServiceContext["credentials"]): string | undefined {
  if (!id) return undefined
  const credential = credentials.find((c) => c.id === id)
  if (!credential) return "This credential is no longer available in this workspace. Pick another one."
  return registryKeysProblem(credential.keys) ?? undefined
}

function mountsProblem(mounts: ServiceMount[], context: ServiceContext): string | undefined {
  for (let i = 0; i < mounts.length; i++) {
    const { volume, path } = mountProblems(mounts, i, context)
    if (volume ?? path) return `Volume ${i + 1}: ${volume ?? path}`
  }
  const added = mounts.filter((mount) => !mount.volumeId).length
  return added && context.volumes.length + added > context.rules.maxVolumes
    ? `A workspace can have at most ${context.rules.maxVolumes} volumes. Use an existing one, or delete one you don't need.`
    : undefined
}

export type ServiceProblems = Partial<
  Record<"name" | "image" | "ports" | "entrypoint" | "command" | "env" | "credentials" | "registry" | "healthcheck" | "memory" | "grace" | "mounts", string>
>

export function serviceProblems(spec: ServiceSpec, context: ServiceContext): ServiceProblems {
  const name = spec.name.trim()
  const maxMemory = context.rules.maxMemoryMb
  const kept = context.switchedOffFrom
  const problems: Record<keyof ServiceProblems, string | null | undefined> = {
    name: !name
      ? "Enter a name."
      : !SUBDOMAIN_RE.test(name)
        ? "Use lowercase letters, digits and -, at most 63, and don't start or end with -."
        : context.services.some((s) => s.id !== context.serviceId && s.name === name)
          ? `This workspace already has a service named ${name}. Choose another name.`
          : null,
    image: kept?.image === spec.image ? null : imageProblem(spec.image, context.rules),
    ports: portsProblem(spec.ports),
    entrypoint: argsProblem(spec.entrypoint, 32, 1024),
    command: argsProblem(spec.command, 64, 4096),
    env: envProblem(spec, context)?.text,
    credentials: credentialsProblem(spec.credentialIds, context.credentials),
    registry: registryProblem(spec.registryCredentialId, context.credentials),
    healthcheck: spec.healthcheck.includes("\0")
      ? "It can't contain a NUL byte."
      : bytes(spec.healthcheck) > MAX_HEALTHCHECK_BYTES
        ? "Use at most 1 KB."
        : null,
    memory:
      spec.memoryMb !== null &&
      kept?.memoryMb !== spec.memoryMb &&
      !(Number.isInteger(spec.memoryMb) && spec.memoryMb >= MIN_SERVICE_MEMORY_MB && spec.memoryMb <= maxMemory)
        ? `Enter ${MIN_SERVICE_MEMORY_MB} to ${maxMemory} MB, or leave it empty.`
        : null,
    grace:
      Number.isInteger(spec.stopGraceS) && spec.stopGraceS >= MIN_STOP_GRACE_S && spec.stopGraceS <= MAX_STOP_GRACE_S
        ? null
        : `Enter ${MIN_STOP_GRACE_S} to ${MAX_STOP_GRACE_S} seconds.`,
    mounts: mountsProblem(spec.mounts, context),
  }
  return Object.fromEntries(Object.entries(problems).filter(([, problem]) => problem)) as ServiceProblems
}

export const SERVICE_FIELD_LABELS: Record<keyof ServiceProblems, string> = {
  name: "Name",
  image: "Container image",
  ports: "Ports",
  registry: "Registry sign-in",
  mounts: "Volumes",
  env: "Settings (environment variables)",
  credentials: "Credentials",
  command: "Command",
  entrypoint: "Entrypoint",
  healthcheck: "Health check",
  memory: "Memory limit",
  grace: "Time to shut down",
}

export const cleanSpec = (spec: ServiceSpec): ServiceSpec => ({
  ...spec,
  name: spec.name.trim(),
  image: spec.image.trim(),
  entrypoint: spec.entrypoint.trim(),
  command: spec.command.trim(),
  healthcheck: spec.healthcheck.trim(),
  ports: [...spec.ports].sort((a, b) => a - b),
  env: filledEnv(spec.env),
  credentialIds: [...new Set(spec.credentialIds)],
  mounts: spec.mounts.map((mount) => ({ ...mount, newName: mount.volumeId ? "" : mount.newName.trim(), mountPath: mount.mountPath.trim() })),
})

export const serviceSpecOf = ({
  name,
  image,
  entrypoint,
  command,
  ports,
  env,
  credentialIds,
  registryCredentialId,
  healthcheck,
  memoryMb,
  stopGraceS,
  mounts,
}: ServiceSpec): ServiceSpec => ({
  name,
  image,
  entrypoint,
  command,
  ports,
  env,
  credentialIds,
  registryCredentialId,
  healthcheck,
  memoryMb,
  stopGraceS,
  mounts,
})
