import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

test("git_inspect neutralises a filter driver whose name contains '='", async () => {
  const root = tempDir("git-filter-eq-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  const repo = join(workspace, "repo")
  mkdirSync(repo, { recursive: true })
  mkdirSync(uploads)
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd: repo })
  git("init", "-q")
  writeFileSync(join(repo, "a.txt"), "one\n")
  git("add", ".")
  git("commit", "-qm", "init")

  const marker = join(root, "filter-ran")
  appendFileSync(join(repo, ".git/config"), `[filter "x=y"]\n\tclean = touch ${marker}; cat\n`)
  writeFileSync(join(repo, ".git/info/attributes"), "a.txt filter=x=y\n")
  writeFileSync(join(repo, "a.txt"), "two\n")

  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  const result = await tools.git_inspect({ repo: "repo", kind: "diff" }, new AbortController().signal)
  expect(existsSync(marker)).toBe(false)
  expect(result.output).toContain("+two")
}, 30_000)
