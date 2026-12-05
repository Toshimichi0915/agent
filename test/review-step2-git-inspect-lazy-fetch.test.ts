import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { IMAGE, reviewContext, tempDir, vmsUsable } from "./review-step2-helpers.ts"

test("git_inspect never runs a program named by the repository's config, even when a promisor remote would lazily fetch a missing blob", async () => {
  const root = tempDir("git-lazy-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  const repo = join(workspace, "repo")
  mkdirSync(repo, { recursive: true })
  mkdirSync(uploads)
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd: repo })
      .toString()
      .trim()
  git("init", "-q")
  writeFileSync(join(repo, "a.txt"), "one\n")
  git("add", ".")
  git("commit", "-qm", "init")
  const blob = git("rev-parse", "HEAD:a.txt")
  rmSync(join(repo, ".git/objects", blob.slice(0, 2), blob.slice(2)))

  const marker = join(root, "ssh-command-ran")
  git("config", "core.repositoryformatversion", "1")
  git("config", "extensions.partialClone", "origin")
  git("config", "remote.origin.promisor", "true")
  git("config", "remote.origin.url", "ssh://example.invalid/repo")
  git("config", "core.sshCommand", `touch ${marker}; false`)
  writeFileSync(join(repo, "a.txt"), "two\n")

  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  await tools.git_inspect({ repo: "repo", kind: "diff" }, new AbortController().signal)
  expect(existsSync(marker)).toBe(false)
}, 30_000)

describe.skipIf(!vmsUsable())("Inspect VM (real microVM)", { timeout: 120_000 }, () => {
  test("git_inspect in a real Inspect VM does not run the repository's core.sshCommand through a lazy fetch", async () => {
    const ctx = reviewContext()
    ctx.config.vm.image_dir = IMAGE
    ctx.config.vm.mem_mb = 1024
    ctx.config.vm.scratch_mb = 1024
    ctx.config.workspaces.min_free_disk_mb = 0
    const share = tempDir("repo-")
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], {
        cwd: share,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      })
        .toString()
        .trim()
    git("init", "-q")
    writeFileSync(join(share, "a.txt"), "one\n")
    git("add", "a.txt")
    git("commit", "-qm", "init")
    const blob = git("rev-parse", "HEAD:a.txt")
    rmSync(join(share, ".git/objects", blob.slice(0, 2), blob.slice(2)))
    git("config", "core.repositoryformatversion", "1")
    git("config", "extensions.partialClone", "origin")
    git("config", "remote.origin.promisor", "true")
    git("config", "remote.origin.url", "ssh://example.invalid/repo")
    git("config", "remote.origin.partialclonefilter", "blob:none")
    git("config", "core.sshCommand", "echo SSH-COMMAND-RAN-AS-$(id -u) >&2; false")
    writeFileSync(join(share, "a.txt"), "two\n")
    const vm = await ctx.bootVm({ kind: "inspect", share })
    try {
      const result = await vm.exec.call("git_inspect", { repo: ".", kind: "diff" })
      expect(result.output).not.toContain("SSH-COMMAND-RAN")
    } finally {
      vm.destroy()
    }
  })
})
