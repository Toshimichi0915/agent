import { isUtf8 } from "node:buffer"
import { spawn } from "node:child_process"
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
  type Dirent,
} from "node:fs"
import { isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { setImmediate as tick } from "node:timers/promises"

import { BASH_INLINE_HEAD, BASH_INLINE_TAIL, DEFAULT_PAGE_LINES, looksBinary, PAGE_BYTES, pageLines, type ExecMethods } from "../shared/exec.ts"

export type ToolEnv = {
  workspace: string
  uploads: string
  forbidden: string[]
  retryStale: boolean
  spillDir?: string
  env: NodeJS.ProcessEnv
  secretEnv?: () => Record<string, string>
}

type Handler<M extends keyof ExecMethods> = (
  params: ExecMethods[M]["params"],
  signal: AbortSignal,
) => Promise<ExecMethods[M]["result"]> | ExecMethods[M]["result"]
export type Handlers = { [M in keyof ExecMethods]: Handler<M> }
export type FileHandlers = Omit<
  Handlers,
  | "secrets"
  | "browser"
  | "login_start"
  | "vnc_connect"
  | "storage_state"
  | "web_sites"
  | "web_restart"
  | "web_shutdown"
  | "check_secrets"
  | "check_forget"
  | "run_check"
  | "sync"
>

const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_WALK_ENTRIES = 200_000
const MAX_GLOB_RESULTS = 2000
const MAX_READ_LINES = 10_000
const MAX_LS_ENTRIES = 5000
const DEFAULT_GREP_RESULTS = 100
const GREP_CONTEXT_CHARS = 16 * 1024
const GREP_KEEP_BYTES = 4 * 1024 * 1024
const OUTPUT_KEEP_BYTES = 256 * 1024
const BASH_SPILL_THRESHOLD = BASH_INLINE_HEAD + BASH_INLINE_TAIL
const BASH_SPILL_MAX_BYTES = 4 * 1024 * 1024
const BASH_SPILL_MAX_FILES = 16
const DEFAULT_BASH_TIMEOUT_MS = 120_000
const MAX_BASH_TIMEOUT_MS = 3_600_000
const DRAIN_GRACE_MS = 200
const SKIPPED_DIRS = new Set([".git", "node_modules"])

const under = (path: string, root: string) => path === root || path.startsWith(root + sep)

type Kept = { head: Buffer; tail: Buffer; tailStartsLine: boolean }

function wholeLines({ head, tail, tailStartsLine }: Kept, omittedBytes: number): string {
  if (omittedBytes === 0) return Buffer.concat([head, tail]).toString("utf8")
  const before = head.subarray(0, head.lastIndexOf("\n") + 1)
  const after = tailStartsLine ? tail : tail.subarray(tail.indexOf("\n") + 1 || tail.length)
  return `${before.toString("utf8")}...[truncated ${omittedBytes + head.length - before.length + tail.length - after.length} bytes]...\n${after.toString("utf8")}`
}

const MAX_GIT_FILTERS = 200
const GREP_CHUNK_BYTES = 1024 * 1024
const GREP_OVERLAP_CHARS = 4096
const BOM = /^\uFEFF/
const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n")
const GREP_MAX_FILE_BYTES = 64 * 1024 * 1024

export function createTools(env: ToolEnv): FileHandlers {
  const workspace = realpathSync(env.workspace)
  const uploads = realpathSync(env.uploads)
  let spillSeq = 0
  const spilled: string[] = []

  function stale<T>(fn: () => T): T {
    for (let attempt = 0; ; attempt++) {
      try {
        return fn()
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!env.retryStale || attempt >= 3 || (code !== "ESTALE" && code !== "EIO")) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1))
      }
    }
  }

  function tracker() {
    const touched = new Set<string>()
    const judge = (canonical: string) => {
      if (env.forbidden.some((root) => under(canonical, root))) return "forbidden"
      if (under(canonical, uploads) && canonical !== uploads) touched.add(relative(uploads, canonical).split(sep)[0]!)
      return canonical
    }
    const opened = <T>(path: string, use: (fd: number) => T): T =>
      stale(() => {
        const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
        try {
          if (judge(readlinkSync(`/proc/self/fd/${fd}`)) === "forbidden") throw new Error(`Access to ${path} is not allowed.`)
          return use(fd)
        } finally {
          closeSync(fd)
        }
      })
    const check = (path: string): string | "missing" | "forbidden" => {
      let canonical: string
      try {
        canonical = stale(() => realpathSync(path))
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR")
          return env.forbidden.some((root) => under(resolve(path), root)) ? "forbidden" : "missing"
        throw error
      }
      return judge(canonical)
    }
    return {
      check,
      opened,
      entries: (dir: string) => opened(dir, (fd) => readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true })),
      usable: (path: string) => check(path) !== "missing" && check(path) !== "forbidden",
      uploads: () => [...touched].sort(),
    }
  }

  function baseOf(cwd: string | undefined): string {
    if (!cwd) return workspace
    const joined = join(workspace, cwd)
    try {
      const real = stale(() => realpathSync(joined))
      if (under(real, workspace) && statSync(real).isDirectory()) return joined
    } catch {
      return workspace
    }
    return workspace
  }

  function located(path: string | undefined, cwd: string | undefined, track: ReturnType<typeof tracker>): { absolute: string; target: string } {
    const absolute = resolve(baseOf(cwd), path ?? ".")
    const verdict = track.check(absolute)
    if (verdict === "forbidden") throw new Error(`Access to ${absolute} is not allowed.`)
    if (verdict === "missing") throw new Error(`${absolute} does not exist.`)
    return { absolute, target: verdict }
  }

  async function* walk(
    root: string,
    track: ReturnType<typeof tracker>,
    signal: AbortSignal,
    walked: { capped: boolean },
  ): AsyncGenerator<{ path: string; entry: Dirent }> {
    const pending = [root]
    let seen = 0
    while (pending.length) {
      const dir = pending.pop()!
      let entries: Dirent[]
      try {
        entries = track.entries(dir)
      } catch {
        continue
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : 1))
      for (const entry of entries) {
        if (signal.aborted) throw new Error("cancelled")
        if (++seen > MAX_WALK_ENTRIES) {
          walked.capped = true
          return
        }
        if (seen % 500 === 0) await tick()
        const path = join(dir, entry.name)
        if (!track.usable(path)) continue
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRS.has(entry.name)) pending.push(path)
          continue
        }
        yield { path, entry }
      }
    }
  }

  function readText(path: string, track: ReturnType<typeof tracker>): string | null {
    return track.opened(path, (fd) => {
      const stat = fstatSync(fd)
      if (stat.isDirectory()) throw new Error(`${path} is a directory; use LS.`)
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null
      const data = readFileSync(fd)
      return looksBinary(data) ? null : data.toString("utf8").replace(BOM, "")
    })
  }

  function beneathWorkspace(path: string, cwd: string | undefined, create = true): { dirFd: number; name: string } {
    const absolute = resolve(baseOf(cwd), path)
    const parts = relative(workspace, absolute).split(sep)
    if (!under(absolute, workspace) || absolute === workspace)
      throw new Error(`${absolute} is outside ${env.workspace}; files can only be written inside the workspace.`)
    const name = parts.pop()!
    let current = workspace
    for (const part of parts) {
      const next = join(current, part)
      try {
        current = realpathSync(next)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create) throw error
        mkdirSync(next)
        current = next
      }
      if (!under(current, workspace)) throw new Error(`${absolute} leads outside ${env.workspace}.`)
    }
    const dirFd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY)
    if (!under(readlinkSync(`/proc/self/fd/${dirFd}`), workspace)) {
      closeSync(dirFd)
      throw new Error(`${absolute} leads outside ${env.workspace}.`)
    }
    return { dirFd, name }
  }

  function regularFile<T>(path: string, cwd: string | undefined, verb: string, flags: number, use: (fd: number, size: number, target: string) => T): T {
    const { dirFd, name } = beneathWorkspace(path, cwd, (flags & constants.O_CREAT) !== 0)
    try {
      const fd = openSync(`/proc/self/fd/${dirFd}/${name}`, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile()) throw new Error(`${path} is not a regular file.`)
        return use(fd, stat.size, readlinkSync(`/proc/self/fd/${fd}`))
      } finally {
        closeSync(fd)
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ELOOP") throw new Error(`${path} is a symbolic link; ${verb} its target path instead.`, { cause: error })
      if (code === "ENXIO" || code === "EISDIR") throw new Error(`${path} is not a regular file.`, { cause: error })
      throw error
    } finally {
      closeSync(dirFd)
    }
  }

  const writeBeneath = (path: string, cwd: string | undefined, content: string) =>
    regularFile(path, cwd, "write to", constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, (fd, _size, target) => {
      const data = Buffer.from(content)
      for (let written = 0; written < data.length;) written += writeSync(fd, data, written)
      return { bytes: data.length, target }
    })

  function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal; spill?: boolean }) {
    return new Promise<Omit<ExecMethods["bash"]["result"], "output"> & { kept: Kept }>((done, fail) => {
      const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
      const head: Buffer[] = []
      let headBytes = 0
      let tail: Buffer = Buffer.alloc(0)
      let tailStartsLine = false
      let omittedBytes = 0
      let totalBytes = 0
      let timedOut = false
      let spillFd: number | null = null
      let spillPath: string | undefined
      let spillWritten = 0
      let spillTruncated = false
      let spillFailed = false
      let settled = false
      const closeSpill = (discard = false) => {
        if (spillFd !== null) {
          try {
            closeSync(spillFd)
          } catch {
            void 0
          }
          spillFd = null
        }
        if (discard && spillPath) {
          const drop = spillPath
          spillPath = undefined
          const at = spilled.indexOf(drop)
          if (at >= 0) spilled.splice(at, 1)
          try {
            unlinkSync(drop)
          } catch {
            void 0
          }
        }
      }
      const writeSpill = (buf: Buffer) => {
        if (spillFd === null || !buf.length) return
        const room = BASH_SPILL_MAX_BYTES - spillWritten
        if (room <= 0) {
          spillTruncated = true
          return
        }
        const slice = buf.length > room ? ((spillTruncated = true), buf.subarray(0, room)) : buf
        try {
          for (let written = 0; written < slice.length;) written += writeSync(spillFd, slice, written)
          spillWritten += slice.length
        } catch {
          spillFailed = true
          closeSpill(true)
        }
      }
      const openSpill = () => {
        if (!env.spillDir || spillFailed || spillFd !== null) return
        try {
          mkdirSync(env.spillDir, { recursive: true, mode: 0o700 })
          if (!lstatSync(env.spillDir).isDirectory()) throw new Error("spill directory is not a directory")
          while (spilled.length >= BASH_SPILL_MAX_FILES) {
            const old = spilled.shift()!
            try {
              unlinkSync(old)
            } catch {
              void 0
            }
          }
          const candidate = join(env.spillDir, `bash-${Date.now()}-${++spillSeq}.log`)
          spillFd = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
          spillPath = candidate
          spilled.push(candidate)
          for (const piece of head) writeSpill(piece)
          if (tail.length) writeSpill(tail)
        } catch {
          spillFailed = true
          closeSpill(true)
        }
      }
      const collect = (chunk: Buffer) => {
        if (options.spill && env.spillDir && !spillFailed) {
          if (spillFd === null && totalBytes + chunk.length > BASH_SPILL_THRESHOLD) openSpill()
          writeSpill(chunk)
        }
        totalBytes += chunk.length
        const room = OUTPUT_KEEP_BYTES - headBytes
        if (room > 0) {
          head.push(chunk.subarray(0, room))
          headBytes += Math.min(room, chunk.length)
        }
        if (chunk.length > room) {
          const joined = Buffer.concat([tail, chunk.subarray(Math.max(room, 0))])
          const cut = Math.max(0, joined.length - OUTPUT_KEEP_BYTES)
          if (cut > 0) tailStartsLine = joined[cut - 1] === 10
          omittedBytes += cut
          tail = joined.subarray(cut)
        }
      }
      const kill = () => {
        try {
          process.kill(-child.pid!, "SIGKILL")
        } catch {
          child.kill("SIGKILL")
        }
      }
      const timer = setTimeout(() => {
        timedOut = true
        kill()
      }, options.timeoutMs)
      options.signal.addEventListener("abort", kill, { once: true })
      child.stdout.on("data", collect)
      child.stderr.on("data", collect)
      child.on("error", (error) => {
        clearTimeout(timer)
        closeSpill(true)
        fail(error)
      })
      child.once("exit", (exitCode, signal) => {
        clearTimeout(timer)
        const settle = () => {
          if (settled) return
          settled = true
          clearTimeout(grace)
          child.off("close", settle)
          options.signal.removeEventListener("abort", kill)
          child.stdout.destroy()
          child.stderr.destroy()
          if (options.signal.aborted) {
            closeSpill(true)
            return fail(new Error("cancelled"))
          }
          closeSpill(false)
          done({
            exitCode,
            signal,
            timedOut,
            omittedBytes,
            ...(spillPath ? { spillPath, totalBytes, ...(spillTruncated ? { spillTruncated: true } : {}) } : {}),
            kept: { head: Buffer.concat(head), tail, tailStartsLine },
          })
        }
        const grace = setTimeout(settle, DRAIN_GRACE_MS)
        child.once("close", settle)
      })
    })
  }

  function excerpt(text: string, at: number): { text: string; at: number } {
    const start = Math.max(0, at - GREP_CONTEXT_CHARS)
    const end = at + GREP_CONTEXT_CHARS
    return { text: `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`, at: at - start + (start > 0 ? 1 : 0) }
  }

  return {
    read({ path, offset = 1, limit = DEFAULT_PAGE_LINES, cwd }) {
      const track = tracker()
      const { absolute, target } = located(path, cwd, track)
      const text = readText(absolute, track)
      if (text === null) throw new Error(`${absolute} is binary or larger than 4 MB.`)
      const page = pageLines(text, { start: offset, limit, maxBytes: PAGE_BYTES, maxLines: MAX_READ_LINES, truncateLongLine: false })
      return {
        content: page.content,
        totalLines: page.totalLines,
        uploads: track.uploads(),
        target,
        ...(page.shownEnd !== page.totalLines ? { shownEnd: page.shownEnd } : {}),
        ...(page.lineTruncated ? { lineTruncated: true } : {}),
      }
    },

    ls({ path, cwd }) {
      const track = tracker()
      const { absolute, target } = located(path, cwd, track)
      if (!stale(() => statSync(absolute)).isDirectory()) throw new Error(`${absolute} is a file; use Read.`)
      const visible = track.entries(absolute).filter((entry) => track.check(join(absolute, entry.name)) !== "forbidden")
      const entries = visible
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .slice(0, MAX_LS_ENTRIES)
        .map((entry) => {
          const type = entry.isSymbolicLink()
            ? ("symlink" as const)
            : entry.isDirectory()
              ? ("dir" as const)
              : entry.isFile()
                ? ("file" as const)
                : ("other" as const)
          let size = 0
          try {
            if (type === "file") size = lstatSync(join(absolute, entry.name)).size
          } catch {
            size = 0
          }
          return { name: entry.name, type, size }
        })
      return { entries, truncated: visible.length > MAX_LS_ENTRIES, uploads: track.uploads(), target }
    },

    async glob({ pattern, path, cwd }, signal) {
      const track = tracker()
      const { absolute: root, target } = located(path, cwd, track)
      if (!stale(() => statSync(root)).isDirectory()) throw new Error(`${root} is a file; give Glob a folder to search in.`)
      const found: { path: string; mtime: number }[] = []
      const walked = { capped: false }
      for await (const { path: file } of walk(root, track, signal, walked)) {
        if (!matchesGlob(relative(root, file), pattern)) continue
        let mtime: number
        try {
          mtime = statSync(file).mtimeMs
        } catch {
          mtime = 0
        }
        found.push({ path: file, mtime })
      }
      found.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1))
      return {
        paths: found.slice(0, MAX_GLOB_RESULTS).map((f) => f.path),
        truncated: found.length > MAX_GLOB_RESULTS || walked.capped,
        uploads: track.uploads(),
        target,
      }
    },

    async grep({ pattern, path, glob, ignoreCase, maxResults = DEFAULT_GREP_RESULTS, cwd }, signal) {
      const track = tracker()
      const { absolute: root, target } = located(path, cwd, track)
      let regex: RegExp
      try {
        regex = new RegExp(pattern, ignoreCase ? "i" : "")
      } catch (error) {
        throw new Error(`Invalid regular expression: ${(error as Error).message}`, { cause: error })
      }
      const matches: ExecMethods["grep"]["result"]["matches"] = []
      const limit = Math.min(Math.max(1, Math.floor(maxResults)), 2000)
      const walked = { capped: false }
      let kept = 0
      const full = () => matches.length > limit || kept > GREP_KEEP_BYTES
      const scan = (file: string) => {
        try {
          track.opened(file, (fd) => {
            if (!fstatSync(fd).isFile()) return
            const chunk = Buffer.alloc(GREP_CHUNK_BYTES)
            const decoder = new StringDecoder("utf8")
            let rest = ""
            let line = 1
            let reported = false
            const test = (text: string) => {
              const found = reported || full() ? null : regex.exec(text)
              if (!found) return
              reported = true
              const shown = excerpt(text, found.index)
              kept += Buffer.byteLength(JSON.stringify(shown.text)) + Buffer.byteLength(file)
              matches.push({ path: file, line, ...shown })
            }
            for (let read = 0, n: number; !full() && (n = readSync(fd, chunk)) > 0; read += n) {
              if (read === 0 && looksBinary(chunk.subarray(0, n))) return
              if (read >= GREP_MAX_FILE_BYTES) return void (walked.capped = true)
              const piece = decoder.write(chunk.subarray(0, n))
              const lines = (rest + (read === 0 ? piece.replace(BOM, "") : piece)).split("\n")
              rest = lines.pop()!
              for (const text of lines) {
                test(text)
                line++
                reported = false
              }
              if (rest.length <= GREP_CHUNK_BYTES) continue
              test(rest)
              rest = rest.slice(-GREP_OVERLAP_CHARS)
            }
            if (rest) test(rest)
          })
        } catch {
          return
        }
      }
      if (stale(() => statSync(root)).isFile()) scan(root)
      else
        for await (const { path: file, entry } of walk(root, track, signal, walked)) {
          if (full()) break
          if (glob && !matchesGlob(relative(root, file), glob) && !matchesGlob(entry.name, glob)) continue
          scan(file)
        }
      return { matches: matches.slice(0, limit), truncated: full() || walked.capped, uploads: track.uploads(), target }
    },

    write({ path, content, cwd }) {
      return writeBeneath(path, cwd, content)
    },

    edit({ path, oldText, newText, replaceAll, cwd }) {
      let current: string
      try {
        current = regularFile(path, cwd, "edit", constants.O_RDONLY, (fd, size) => {
          if (size > MAX_FILE_BYTES) throw new Error(`${path} is larger than 4 MB; change it with Bash instead.`)
          const data = readFileSync(fd)
          if (looksBinary(data) || !isUtf8(data)) throw new Error(`${path} is not UTF-8 text, so Edit would damage it; change it with Bash instead.`)
          return data.toString("utf8")
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${path} does not exist; use Write to create it.`, { cause: error })
        throw error
      }
      if (oldText === "") throw new Error("oldText must not be empty.")
      if (oldText === newText) throw new Error("oldText and newText are identical.")
      const windows = current.includes("\r\n")
      const from = windows && !current.includes(oldText) ? crlf(oldText) : oldText
      const to = windows ? crlf(newText) : newText
      const replacements = current.split(from).length - 1
      if (replacements === 0) throw new Error("oldText was not found in the file.")
      if (replacements > 1 && !replaceAll) throw new Error(`oldText appears ${replacements} times; add surrounding context or set replaceAll.`)
      const { target } = writeBeneath(path, cwd, current.split(from).join(to))
      return { replacements, target }
    },

    async bash({ command, timeoutMs = DEFAULT_BASH_TIMEOUT_MS, cwd }, signal) {
      const { kept, ...result } = await run("/bin/bash", ["-c", command], {
        cwd: baseOf(cwd),
        env: { ...env.env, ...env.secretEnv?.() },
        timeoutMs: Math.min(Math.max(1000, timeoutMs), MAX_BASH_TIMEOUT_MS),
        signal,
        spill: true,
      })
      return { ...result, output: Buffer.concat([kept.head, kept.tail]).toString("utf8") }
    },

    async git_inspect({ repo, kind }, signal) {
      if (isAbsolute(repo) || repo.split(/[\\/]/).includes("..")) throw new Error("repo must be a relative path inside the workspace.")
      const cwd = tracker().check(resolve(workspace, repo))
      if (cwd === "missing") throw new Error(`${repo} does not exist.`)
      if (cwd === "forbidden" || !under(cwd, workspace)) throw new Error("repo must be a relative path inside the workspace.")
      if (!statSync(cwd).isDirectory()) throw new Error(`${repo} is not a folder.`)
      const safe = Object.entries({
        "core.fsmonitor": "false",
        "core.untrackedCache": "false",
        "core.pager": "cat",
        "core.hooksPath": "/dev/null",
        "core.sshCommand": "false",
        "diff.external": "",
        "diff.ignoreSubmodules": "all",
        "protocol.allow": "never",
      })
      const gitWith = (settings: [string, string][], args: string[]) => {
        const overrides = Object.fromEntries(
          settings.flatMap(([key, value], i) => [
            [`GIT_CONFIG_KEY_${i}`, key],
            [`GIT_CONFIG_VALUE_${i}`, value],
          ]),
        )
        const gitEnv = {
          PATH: env.env.PATH,
          HOME: env.env.HOME,
          LANG: "C.UTF-8",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
        }
        return run("git", ["--no-pager", "--no-optional-locks", ...args], {
          cwd,
          env: { ...gitEnv, ...overrides, GIT_CONFIG_COUNT: String(settings.length) },
          timeoutMs: 30_000,
          signal,
        })
      }
      const configured = await gitWith(safe, ["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"])
      const filters = new Set(
        Buffer.concat([configured.kept.head, configured.kept.tail])
          .toString("utf8")
          .split("\0")
          .flatMap((key) => /^filter\.([\s\S]+)\.[^.]+$/.exec(key)?.[1] ?? []),
      )
      if (configured.omittedBytes > 0 || filters.size > MAX_GIT_FILTERS)
        throw new Error("This repository's Git configuration defines too many filters to show its status safely.")
      const inert = [...filters].flatMap((name): [string, string][] => [
        [`filter.${name}.clean`, ""],
        [`filter.${name}.smudge`, ""],
        [`filter.${name}.process`, ""],
        [`filter.${name}.required`, "false"],
      ])
      const git = async (args: string[]) => {
        const { kept, omittedBytes, exitCode } = await gitWith([...safe, ...inert], args)
        return { output: wholeLines(kept, omittedBytes), exitCode, truncated: omittedBytes > 0 }
      }
      const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all"]
      let result = await git(
        kind === "status" ? ["status", "--porcelain=v1", "--branch", "--untracked-files=all", "--ignore-submodules=all"] : [...diff, "HEAD"],
      )
      if (kind === "diff" && result.exitCode !== 0) result = await git(diff)
      return result
    },
  }
}
