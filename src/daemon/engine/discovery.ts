import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { open, opendir, readlink, realpath, type FileHandle } from "node:fs/promises"
import { join } from "node:path"

import type { WorkspaceFolder } from "../../shared/model.ts"
import { BAD_CWD, parseSkillMd, readCwd, RESERVED_SCOPES, workspacePath, type SkillFile } from "../../shared/skills.ts"
import type { Config } from "../config.ts"
import type { WorkspaceRow } from "../db/rows.ts"
import { invalid } from "../errors.ts"
import { O_PATH } from "../fs-safe.ts"

export type Limits = Config["instructions"]
export type FoundFile = { path: string; sha256: string; bytes: number; text: string }
export type FoundSkill = SkillFile & { scope: string; path: string; dir: string; sha256: string }
export type Problem = { path: string; problem: string; name?: string; scope?: string }
export type WorkspaceScan = {
  cwd: string
  cwdMissing: boolean
  instructions: FoundFile[]
  siblings: { path: string; sha256: string }[]
  index: string[]
  skills: FoundSkill[]
  problems: Problem[]
}

const MAX_LISTED = 5000
const MAX_FOLDER_DEPTH = 3
const MAX_FOLDER_VISITS = 2000
const MAX_DEPTH = 16
const SKILL_ROOTS = [".agents/skills", ".claude/skills"]
const SKIPPED = new Set([".git", "node_modules"])

export const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")
const below = (base: string, name: string) => (base ? `${base}/${name}` : name)

export function parseCwd(input: string): string {
  const cwd = readCwd(input)
  if (cwd === null) throw invalid(BAD_CWD)
  return cwd
}

type Node = { fd: number; path: string; key: string; size: number }

export class WorkspaceTree {
  readonly root: string
  readonly limits: Limits

  private constructor(root: string, limits: Limits) {
    this.root = root
    this.limits = limits
  }

  static async open(w: WorkspaceRow, limits: Limits): Promise<WorkspaceTree | null> {
    try {
      return new WorkspaceTree(await realpath(join(w.fs_path, "workspace")), limits)
    } catch {
      return null
    }
  }

  private async node<T>(rel: string, dir: boolean, use: (node: Node) => Promise<T>): Promise<T | null> {
    let handle: FileHandle
    try {
      handle = await open(rel ? join(this.root, rel) : this.root, O_PATH | (dir ? constants.O_DIRECTORY : 0))
    } catch {
      return null
    }
    try {
      const real = await readlink(`/proc/self/fd/${handle.fd}`)
      if (real !== this.root && !real.startsWith(`${this.root}/`)) return null
      const path = real.slice(this.root.length + 1)
      if (path.split("/").includes(".git")) return null
      const stat = await handle.stat({ bigint: true })
      if (dir ? !stat.isDirectory() : !stat.isFile()) return null
      return await use({ fd: handle.fd, path, key: `${stat.dev}:${stat.ino}`, size: Number(stat.size) })
    } catch {
      return null
    } finally {
      await handle.close()
    }
  }

  dir(rel: string): Promise<{ path: string; key: string } | null> {
    return this.node(rel, true, async ({ path, key }) => ({ path, key }))
  }

  list(rel: string): Promise<{ path: string; key: string; names: string[]; dirs: string[]; capped: boolean } | null> {
    return this.node(rel, true, async ({ fd, path, key }) => {
      const names: string[] = []
      const dirs: string[] = []
      let capped = false
      for await (const entry of await opendir(`/proc/self/fd/${fd}`)) {
        if (names.length >= MAX_LISTED) {
          capped = true
          break
        }
        if ([...entry.name].some((c) => c < " " || c === "\u007f" || c === "\ufffd")) continue
        names.push(entry.name)
        if (entry.isDirectory() || entry.isSymbolicLink()) dirs.push(entry.name)
      }
      return { path, key, names: names.sort(), dirs: dirs.sort(), capped }
    })
  }

  file(rel: string): Promise<{ path: string; key: string; text: string | null; problem?: string; sha256: string; bytes: number } | null> {
    const max = this.limits.max_read_kb * 1024
    return this.node(rel, false, async ({ fd, path, key, size }) => {
      if (size > max) return { path, key, text: null, problem: `It is larger than ${this.limits.max_read_kb} KB.`, sha256: "", bytes: size }
      const reader = await open(`/proc/self/fd/${fd}`, constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        const buffer = Buffer.alloc(max + 1)
        let length = 0
        for (let n: number; length < buffer.length && (n = (await reader.read(buffer, length, buffer.length - length)).bytesRead) > 0;) length += n
        const data = buffer.subarray(0, length)
        const problem =
          length > max
            ? `It is larger than ${this.limits.max_read_kb} KB.`
            : data.includes(0)
              ? "It is a binary file."
              : !isUtf8(data)
                ? "It is not UTF-8 text."
                : undefined
        return { path, key, text: problem ? null : data.toString("utf8").replace(/^\uFEFF/, ""), problem, sha256: sha256(data), bytes: length }
      } finally {
        await reader.close()
      }
    })
  }

  async instruction(dir: string, problems?: Problem[]): Promise<FoundFile | null> {
    const found = await this.file(below(dir, "AGENTS.md"))
    if (!found) return null
    if (found.text === null) {
      problems?.push({ path: found.path, problem: found.problem! })
      return null
    }
    return { path: found.path, sha256: found.sha256, bytes: found.bytes, text: found.text }
  }

  async depthOneDirs(problems: Problem[]): Promise<string[]> {
    const listed = await this.list("")
    if (!listed) return []
    const seen = new Set([listed.key])
    const dirs: string[] = []
    for (const name of listed.dirs) {
      if (name.startsWith(".") || SKIPPED.has(name)) continue
      if (dirs.length >= this.limits.max_depth1_dirs) {
        problems.push({ path: "", problem: `Only the first ${this.limits.max_depth1_dirs} folders at the top of the workspace are searched.` })
        break
      }
      const dir = await this.dir(name)
      if (!dir || seen.has(dir.key)) continue
      seen.add(dir.key)
      dirs.push(name)
    }
    return dirs
  }

  async skillsIn(base: string, scope: string, seen: Set<string>, problems: Problem[]): Promise<FoundSkill[]> {
    const found: FoundSkill[] = []
    for (const root of SKILL_ROOTS) {
      const listed = await this.list(below(base, root))
      if (!listed) continue
      const names = listed.names.filter((name) => !name.startsWith("."))
      if (names.length > this.limits.max_entries_per_skill_dir || listed.capped)
        problems.push({ path: listed.path, problem: `Only the first ${this.limits.max_entries_per_skill_dir} entries in this folder are read.` })
      for (const name of names.slice(0, this.limits.max_entries_per_skill_dir)) {
        const dir = await this.dir(below(listed.path, name))
        if (!dir || seen.has(dir.key)) continue
        seen.add(dir.key)
        const file = await this.file(below(dir.path, "SKILL.md"))
        if (!file) continue
        const fallback = name.toLowerCase()
        if (file.text === null) {
          problems.push({ path: file.path, problem: file.problem!, name: fallback, scope })
          continue
        }
        const parsed = parseSkillMd(file.text, fallback)
        if ("error" in parsed) {
          problems.push({ path: file.path, problem: parsed.error, name: fallback, scope })
          continue
        }
        const twin = found.find((skill) => skill.name === parsed.name)
        if (twin?.sha256 === file.sha256) continue
        if (twin) {
          problems.push({ path: file.path, problem: `It has the same name as ${workspacePath(twin.path)}, which is used instead.`, name: parsed.name, scope })
          continue
        }
        found.push({ ...parsed, scope, path: file.path, dir: dir.path, sha256: file.sha256 })
      }
    }
    return found
  }

  async survey(): Promise<{ folders: WorkspaceFolder[]; instructions: string[] }> {
    const folders: WorkspaceFolder[] = []
    const instructions: string[] = []
    const seen = new Set<string>()
    const queues: { path: string; depth: number }[][] = [[{ path: "", depth: 0 }], []]
    let visits = 0
    let queued = 1
    for (const queue of queues) {
      for (const { path, depth } of queue) {
        queued--
        if (visits++ >= MAX_FOLDER_VISITS) break
        const listed = await this.list(path)
        if (!listed || seen.has(listed.key)) continue
        seen.add(listed.key)
        const hidden = listed.path.split("/").some((part) => part.startsWith("."))
        if (listed.names.includes("AGENTS.md")) instructions.push(below(listed.path, "AGENTS.md"))
        const git = listed.names.includes(".git")
        if ((depth === 1 && !hidden) || (depth > 0 && git)) folders.push({ path: listed.path, git })
        if (depth === MAX_FOLDER_DEPTH) continue
        for (const name of listed.dirs) {
          if (SKIPPED.has(name) || queued >= MAX_FOLDER_VISITS) continue
          queues[hidden || name.startsWith(".") ? 1 : 0]!.push({ path: below(listed.path, name), depth: depth + 1 })
          queued++
        }
      }
    }
    return { folders: folders.sort((a, b) => a.path.localeCompare(b.path)), instructions: instructions.sort() }
  }

  async ancestors(target: string): Promise<string[]> {
    const parts = target.split("/").filter(Boolean)
    const isDir = !!(await this.dir(target))
    const dirParts = isDir ? parts : parts.slice(0, -1)
    const dirs = [""]
    for (const [i, part] of dirParts.slice(0, MAX_DEPTH).entries()) {
      if (SKIPPED.has(part)) break
      dirs.push(dirParts.slice(0, i + 1).join("/"))
    }
    return dirs
  }
}

export async function scanWorkspace(w: WorkspaceRow, limits: Limits, cwd: string): Promise<WorkspaceScan> {
  const scan: WorkspaceScan = { cwd, cwdMissing: false, instructions: [], siblings: [], index: [], skills: [], problems: [] }
  const tree = await WorkspaceTree.open(w, limits)
  if (!tree) return { ...scan, cwdMissing: !!cwd }
  const { problems } = scan
  const seenSkillDirs = new Set<string>()
  const seenFiles = new Set<string>()
  const keep = (file: FoundFile | null) => {
    if (!file || seenFiles.has(file.path)) return
    seenFiles.add(file.path)
    scan.instructions.push(file)
  }

  if (cwd) {
    const base = await tree.dir(cwd)
    scan.cwdMissing = !base
    const parts = cwd.split("/")
    const chain = [""]
    for (let i = 1; i <= Math.min(parts.length, MAX_DEPTH); i++) {
      if (SKIPPED.has(parts[i - 1]!)) break
      const dir = parts.slice(0, i).join("/")
      if (!(await tree.dir(dir))) break
      chain.push(dir)
    }
    for (const dir of chain) keep(await tree.instruction(dir, problems))
    const rootSkills = await tree.skillsIn("", "", seenSkillDirs, problems)
    const cwdSkills = base ? await tree.skillsIn(cwd, "", seenSkillDirs, problems) : []
    scan.skills = [...cwdSkills, ...rootSkills.filter((skill) => !cwdSkills.some((own) => own.name === skill.name))]
    return scan
  }

  const root = await tree.instruction("", problems)
  const dirs = await tree.depthOneDirs(problems)
  const nested: FoundFile[] = []
  for (const dir of dirs) {
    const file = await tree.instruction(dir, problems)
    if (file) nested.push(file)
  }
  if (!root && nested.length && nested.every((file) => file.sha256 === nested[0]!.sha256)) {
    keep(nested[0]!)
    scan.siblings = nested.slice(1).map((file) => ({ path: file.path, sha256: file.sha256 }))
  } else {
    keep(root)
    scan.index = nested.map((file) => file.path)
  }

  const skills = await tree.skillsIn("", "", seenSkillDirs, problems)
  for (const dir of dirs) {
    const reserved = RESERVED_SCOPES.includes(dir)
    if (reserved || /\s/.test(dir)) {
      if ((await tree.list(below(dir, SKILL_ROOTS[0]!))) || (await tree.list(below(dir, SKILL_ROOTS[1]!))))
        problems.push({
          path: dir,
          problem: `Skills in a top-level folder ${reserved ? `called ${dir}` : "whose name has a space"} are found only when it is the session's working folder.`,
        })
      continue
    }
    for (const skill of await tree.skillsIn(dir, dir, seenSkillDirs, problems)) {
      if (!skills.some((other) => other.name === skill.name && other.sha256 === skill.sha256)) skills.push(skill)
    }
  }
  scan.skills = skills
  return scan
}

export async function checkCwd(w: WorkspaceRow, limits: Limits, cwd: string): Promise<"ok" | "missing"> {
  if (!cwd) return "ok"
  const tree = await WorkspaceTree.open(w, limits)
  return tree && (await tree.dir(cwd)) ? "ok" : "missing"
}
