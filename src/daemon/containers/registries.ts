import type { RegistryConfigs } from "../../shared/exec.ts"
import type { Config } from "../config.ts"

export const MIRROR_IP = "198.18.0.4"
export const MIRROR_PORT = 5000
export const CACHED_REGISTRIES: Record<string, string> = {
  "docker.io": "registry-1.docker.io",
  "ghcr.io": "ghcr.io",
  "quay.io": "quay.io",
  "gcr.io": "gcr.io",
  "registry.k8s.io": "registry.k8s.io",
  "mcr.microsoft.com": "mcr.microsoft.com",
}

type Mirror = { location: string; insecure: boolean }

function registriesConf(config: Config, cached: boolean): string {
  const mirrors = new Map<string, Mirror[]>()
  const add = (prefix: string, mirror: Mirror) => mirrors.set(prefix, [...(mirrors.get(prefix) ?? []), mirror])
  for (const { prefix, location, insecure } of config.containers.registry_mirrors) add(prefix, { location, insecure })
  if (cached) for (const registry of Object.keys(CACHED_REGISTRIES)) add(registry, { location: `${MIRROR_IP}:${MIRROR_PORT}/${registry}`, insecure: true })
  const tables = [...mirrors].map(([prefix, list]) =>
    [
      `[[registry]]\nprefix = "${prefix}"\nlocation = "${prefix}"`,
      ...list.map((mirror) => `[[registry.mirror]]\nlocation = "${mirror.location}"\ninsecure = ${mirror.insecure}`),
    ].join("\n"),
  )
  return [`unqualified-search-registries = ["docker.io"]\nshort-name-mode = "permissive"`, ...tables].join("\n\n") + "\n"
}

export const registryConfigs = (config: Config): RegistryConfigs => ({
  cached: registriesConf(config, config.containers.registry_cache_enabled),
  direct: registriesConf(config, false),
})
