export const SUBDOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
export const SITE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/
export const MIN_SITE_PORT = 1024
export const MAX_COMMAND_BYTES = 4096
export const MAX_LOG_LINES = 2000
export const AUTH_PREFIX = "/__hortus_auth/"

export function siteNameProblem(name: string): string | null {
  if (!name) return "Enter a name."
  return SITE_NAME_RE.test(name) ? null : "Use only letters, digits, - and _ (no spaces), at most 64 characters."
}

export function subdomainProblem(subdomain: string): string | null {
  if (!subdomain) return null
  if (subdomain.length > 63) return "Use at most 63 characters."
  return SUBDOMAIN_RE.test(subdomain) ? null : "Use lowercase letters, digits and -, and don't start or end with -."
}

export function cwdProblem(cwd: string): string | null {
  if (!cwd.trim()) return "Enter a folder, or . for the top of the workspace."
  if (cwd.startsWith("/")) return "Use a folder inside /workspace without the leading /, such as web or apps/dashboard."
  if (cwd.includes("\\")) return "Use / to separate folders."
  if (cwd.includes("\0")) return "The folder name can't contain a NUL byte."
  if (cwd.split("/").includes("..")) return "The folder must be inside the workspace (no ..)."
  return null
}

export function portProblem(port: number): string | null {
  return Number.isInteger(port) && port >= MIN_SITE_PORT && port <= 65535 ? null : `Use a port from ${MIN_SITE_PORT} to 65535.`
}

export function commandProblem(command: string): string | null {
  if (!command.trim()) return "Enter the command that starts the app."
  if (command.includes("\0")) return "The command can't contain a NUL byte."
  return new TextEncoder().encode(command).length > MAX_COMMAND_BYTES ? "The command can be at most 4 KB. Put longer commands in a script file." : null
}

export function generatedSubdomain(name: string, suffix: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63 - suffix.length - 1)
    .replace(/-+$/, "")
  return `${slug || "site"}-${suffix}`
}

export function siteOrigin(consoleBaseUrl: string, baseDomain: string, subdomain: string): string {
  const console = new URL(consoleBaseUrl)
  return `${console.protocol}//${subdomain}.${baseDomain}${console.port ? `:${console.port}` : ""}`
}

const MAX_RETURN_TO = 2048

export function validReturnTo(raw: string | null | undefined, origin: string): string {
  if (
    !raw ||
    new TextEncoder().encode(raw).length > MAX_RETURN_TO ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.includes("\\") ||
    [...raw].some((c) => c < " " || c === "\x7f")
  )
    return "/"
  try {
    const resolved = new URL(raw, origin)
    return resolved.origin === new URL(origin).origin ? raw : "/"
  } catch {
    return "/"
  }
}
