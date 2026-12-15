import { spawnSync } from "node:child_process"
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, matchesGlob, posix, relative, resolve, sep } from "node:path"

import { pageLines, type ExecMethods } from "../src/shared/exec.ts"

export type GuestHandlers = {
  [M in keyof ExecMethods]?: (params: ExecMethods[M]["params"], signal?: AbortSignal) => ExecMethods[M]["result"] | Promise<ExecMethods[M]["result"]>
}

export type BashStub = {
  match: string | RegExp
  exitCode?: number
  output: string
}

export type WorkspaceGuestOptions = {
  workspaceRoot: string
  scratchRoot: string
  mode: "plan" | "execution"
  allowBash?: boolean
  bashStubs?: BashStub[]
  onWebRestart?: (id: string) => void
}

export type WorkspaceGuestResult = {
  handlers: GuestHandlers
  writtenFiles: Set<string>
  restartedSites: string[]
}

const SKIP_DIRS = new Set([".git", "node_modules"])
const MAX_GLOB = 500
const MAX_GREP = 100

function toPosix(rel: string): string {
  return rel.split(sep).join("/")
}

export function resolveWorkspacePath(root: string, rawPath: string | undefined, cwd?: string): { abs: string; rel: string; target: string } {
  const realRoot = resolve(root)
  const base = cwd ? resolve(realRoot, cwd) : realRoot
  let abs: string
  if (!rawPath || rawPath === ".") {
    abs = base
  } else if (rawPath === "/workspace") {
    abs = realRoot
  } else if (rawPath.startsWith("/workspace/")) {
    abs = resolve(realRoot, rawPath.slice("/workspace/".length))
  } else if (rawPath.startsWith("/")) {
    throw new Error(`Path "${rawPath}" is outside /workspace.`)
  } else {
    abs = resolve(base, rawPath)
  }
  if (abs !== realRoot && !abs.startsWith(realRoot + sep)) {
    throw new Error(`Path "${rawPath ?? ""}" escapes /workspace.`)
  }
  const rel = abs === realRoot ? "" : toPosix(relative(realRoot, abs))
  const target = rel ? `/workspace/${rel}` : "/workspace"
  return { abs, rel, target }
}

function walkFiles(dir: string, root: string, out: { abs: string; rel: string; mtimeMs: number }[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(abs, root, out)
    } else if (entry.isFile()) {
      try {
        out.push({ abs, rel: toPosix(relative(root, abs)), mtimeMs: statSync(abs).mtimeMs })
      } catch {
        continue
      }
    }
  }
}

function globMatches(rel: string, pattern: string): boolean {
  const normalized = pattern.replace(/^\.\//, "")
  if (matchesGlob(rel, normalized)) return true
  if (normalized.startsWith("**/") && matchesGlob(rel, normalized.slice(3))) return true
  if (!normalized.includes("/") && matchesGlob(posix.basename(rel), normalized)) return true
  return false
}

function rewriteWorkspacePaths(command: string, root: string): string {
  return command.replace(/(?<![\w.-])\/workspace(?=\/|[\s'"`;|&<>(){}]|$)/g, root)
}

export function createWorkspaceGuest(opts: WorkspaceGuestOptions): WorkspaceGuestResult {
  const writtenFiles = new Set<string>()
  const restartedSites: string[] = []
  const workspaceRoot = resolve(opts.workspaceRoot)
  let planRoot: string | null = null

  const activeRoot = () => {
    if (opts.mode === "execution") return workspaceRoot
    if (!planRoot) {
      planRoot = join(opts.scratchRoot, "plan-overlay")
      mkdirSync(planRoot, { recursive: true })
      if (existsSync(workspaceRoot)) cpSync(workspaceRoot, planRoot, { recursive: true })
    }
    return planRoot
  }

  const handlers: GuestHandlers = {
    read: (params) => {
      const root = activeRoot()
      const { abs, target } = resolveWorkspacePath(root, params.path, params.cwd)
      const stat = statSync(abs)
      if (!stat.isFile()) throw new Error(`${target} is not a file.`)
      const text = readFileSync(abs, "utf8")
      const paged = pageLines(text, { start: params.offset, limit: params.limit })
      return {
        content: paged.content,
        totalLines: paged.totalLines,
        uploads: [],
        shownEnd: paged.shownEnd,
        lineTruncated: paged.lineTruncated,
        target,
      }
    },

    ls: (params) => {
      const root = activeRoot()
      const { abs, target } = resolveWorkspacePath(root, params.path, params.cwd)
      const entries = readdirSync(abs, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((entry) => {
          const full = join(abs, entry.name)
          const st = lstatSync(full)
          const type: "file" | "dir" | "symlink" | "other" = entry.isSymbolicLink()
            ? "symlink"
            : entry.isDirectory()
              ? "dir"
              : entry.isFile()
                ? "file"
                : "other"
          return { name: entry.name, type, size: st.size }
        })
      return { entries, truncated: false, uploads: [], target }
    },

    glob: (params) => {
      const root = activeRoot()
      const { abs, target } = resolveWorkspacePath(root, params.path, params.cwd)
      const files: { abs: string; rel: string; mtimeMs: number }[] = []
      walkFiles(abs, abs, files)
      files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel))
      const matched = files.filter((f) => globMatches(f.rel, params.pattern))
      const truncated = matched.length > MAX_GLOB
      return { paths: matched.slice(0, MAX_GLOB).map((f) => f.rel), truncated, uploads: [], target }
    },

    grep: (params) => {
      const root = activeRoot()
      const { abs, target } = resolveWorkspacePath(root, params.path, params.cwd)
      const regex = new RegExp(params.pattern, params.ignoreCase ? "i" : "")
      const maxResults = Math.min(params.maxResults ?? MAX_GREP, 2000)
      const files: { abs: string; rel: string; mtimeMs: number }[] = []
      const st = statSync(abs)
      if (st.isFile()) {
        files.push({ abs, rel: toPosix(relative(root, abs)), mtimeMs: st.mtimeMs })
      } else {
        walkFiles(abs, abs, files)
      }
      const matches: ExecMethods["grep"]["result"]["matches"] = []
      let truncated = false
      for (const file of files) {
        if (params.glob && !globMatches(file.rel, params.glob)) continue
        let content: string
        try {
          content = readFileSync(file.abs, "utf8")
        } catch {
          continue
        }
        if (content.includes("\0")) continue
        const lines = content.split("\n")
        for (let i = 0; i < lines.length; i++) {
          const m = regex.exec(lines[i]!)
          if (!m) continue
          if (matches.length >= maxResults) {
            truncated = true
            break
          }
          matches.push({ path: file.rel, line: i + 1, text: lines[i]!, at: m.index })
        }
        if (truncated) break
      }
      return { matches, truncated, uploads: [], target }
    },

    write: (params) => {
      const root = activeRoot()
      const { abs, rel, target } = resolveWorkspacePath(root, params.path, params.cwd)
      mkdirSync(dirname(abs), { recursive: true })
      const buf = Buffer.from(params.content, "utf8")
      writeFileSync(abs, buf)
      writtenFiles.add(rel)
      return { bytes: buf.length, target }
    },

    edit: (params) => {
      const root = activeRoot()
      const { abs, rel, target } = resolveWorkspacePath(root, params.path, params.cwd)
      const current = readFileSync(abs, "utf8")
      const occurrences = params.oldText ? current.split(params.oldText).length - 1 : 0
      if (occurrences === 0) throw new Error(`old_text was not found in ${target}.`)
      if (occurrences > 1 && !params.replaceAll) throw new Error(`old_text matched ${occurrences} times in ${target}; set replace_all or give more context.`)
      const updated = params.replaceAll ? current.replaceAll(params.oldText, params.newText) : current.replace(params.oldText, params.newText)
      writeFileSync(abs, updated, "utf8")
      writtenFiles.add(rel)
      return { replacements: params.replaceAll ? occurrences : 1, target }
    },

    bash: (params) => {
      for (const stub of opts.bashStubs ?? []) {
        const hit = typeof stub.match === "string" ? params.command.includes(stub.match) : stub.match.test(params.command)
        if (hit) {
          return { exitCode: stub.exitCode ?? 0, signal: null, timedOut: false, output: stub.output, omittedBytes: 0 }
        }
      }
      if (opts.allowBash === false) {
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          output: "Bash is disabled in this eval case; use Read, LS, Glob, Grep, Write, or Edit.",
          omittedBytes: 0,
        }
      }
      const root = activeRoot()
      const cwd = params.cwd ? resolveWorkspacePath(root, ".", params.cwd).abs : root
      const home = join(opts.scratchRoot, "bash-home")
      mkdirSync(home, { recursive: true })
      const rewritten = rewriteWorkspacePaths(params.command, root)
      const timeout = Math.min(params.timeoutMs ?? 10_000, 15_000)
      const res = spawnSync("bash", ["-c", rewritten], {
        cwd,
        timeout,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: home,
          TMPDIR: home,
          GIT_CEILING_DIRECTORIES: dirname(root),
          LC_ALL: "C.UTF-8",
        },
        maxBuffer: 1024 * 1024,
      })
      const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
      const combined = `${res.stdout ?? ""}${res.stderr ?? ""}`.replaceAll(root, "/workspace")
      return {
        exitCode: timedOut ? null : (res.status ?? 1),
        signal: res.signal ?? null,
        timedOut,
        output: combined,
        omittedBytes: 0,
      }
    },

    secrets: () => ({ credentials: 0 }),

    web_sites: (params) => ({
      sites: Object.fromEntries(params.sites.map((s) => [s.id, { state: "running" as const, exitCode: null, signal: null }])),
    }),

    web_restart: (params) => {
      restartedSites.push(params.id)
      opts.onWebRestart?.(params.id)
      return { state: "running", exitCode: null, signal: null }
    },

    web_shutdown: () => ({ ok: true }),
  }

  return { handlers, writtenFiles, restartedSites }
}
