import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

test("a git_inspect diff larger than the output buffer is cut at line boundaries around a marker line that counts the dropped bytes", async () => {
  const root = tempDir("git-inspect-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  mkdirSync(join(workspace, "repo"), { recursive: true })
  mkdirSync(uploads)
  const repo = join(workspace, "repo")
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd: repo, maxBuffer: 64 << 20 })
  const lines = (prefix: string) => Array.from({ length: 40_000 }, (_, i) => `${prefix} line number ${i} with some padding text`).join("\n") + "\n"
  writeFileSync(join(repo, "big.txt"), lines("old"))
  git("init", "-q")
  git("add", ".")
  git("commit", "-qm", "init")
  writeFileSync(join(repo, "big.txt"), lines("new"))

  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  const result = await tools.git_inspect({ repo: "repo", kind: "diff" }, new AbortController().signal)
  expect(result.truncated).toBe(true)
  const diff = git("--no-pager", "diff", "--no-color", "HEAD")
  const full = new Set(diff.toString("utf8").split("\n"))
  const spliced = result.output.split("\n").filter((line) => line !== "" && !full.has(line))
  expect(spliced).toEqual([expect.stringMatching(/^\.\.\.\[truncated \d+ bytes\]\.\.\.$/)])
  const marker = spliced[0]!
  const [head, tail] = result.output.split(`${marker}\n`)
  expect(diff.toString("utf8").startsWith(head!)).toBe(true)
  expect(diff.toString("utf8").endsWith(tail!)).toBe(true)
  expect(Buffer.byteLength(head!) + Number(/\d+/.exec(marker)![0]) + Buffer.byteLength(tail!)).toBe(diff.length)
}, 30_000)

test("a cut that lands exactly on a line boundary keeps every line of the kept end", async () => {
  const root = tempDir("git-inspect-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  const repo = join(workspace, "repo")
  mkdirSync(repo, { recursive: true })
  mkdirSync(uploads)
  execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: repo })
  const names = Array.from({ length: 9000 }, (_, i) => String(i).padStart(60, "0"))
  for (const name of names) writeFileSync(join(repo, name), "")

  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  const result = await tools.git_inspect({ repo: "repo", kind: "status" }, new AbortController().signal)
  expect(result.truncated).toBe(true)
  const keptEnd = result.output.split(/^\.\.\.\[truncated \d+ bytes\]\.\.\.\n/m)[1]!
  expect(keptEnd.split("\n").filter(Boolean)).toEqual(names.slice(-4096).map((name) => `?? ${name}`))
}, 30_000)
