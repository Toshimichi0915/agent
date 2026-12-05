import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

test("git_inspect neutralises a filter driver even when the repository's filter config is larger than the output buffer", async () => {
  const root = tempDir("git-filter-")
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
  const pad = (from: number) => Array.from({ length: 20_000 }, (_, i) => `\tv${from + i} = x\n`).join("")
  appendFileSync(join(repo, ".git/config"), `[filter "pad"]\n${pad(0)}[filter "evil"]\n\tclean = touch ${marker}; cat\n[filter "pad"]\n${pad(20_000)}`)
  writeFileSync(join(repo, ".gitattributes"), "a.txt filter=evil\n")
  writeFileSync(join(repo, "a.txt"), "two\n")

  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  await tools.git_inspect({ repo: "repo", kind: "diff" }, new AbortController().signal)
  expect(existsSync(marker)).toBe(false)
}, 30_000)
