import { execFileSync } from "node:child_process"
import { appendFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { IMAGE, reviewContext, tempDir, vmsUsable } from "./review-step2-helpers.ts"

function vmContext(): Ctx {
  const ctx = reviewContext()
  ctx.config.vm.image_dir = IMAGE
  ctx.config.vm.mem_mb = 1024
  ctx.config.vm.scratch_mb = 1024
  ctx.config.workspaces.min_free_disk_mb = 0
  return ctx
}

function hostRepo(dir: string) {
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], {
      cwd: dir,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    })
  git("init", "-q")
  writeFileSync(join(dir, "a.txt"), "one\n")
  git("add", "a.txt")
  git("commit", "-qm", "init")
  return git
}

describe.skipIf(!vmsUsable())("Inspect VM (real microVM)", { timeout: 120_000 }, () => {
  test("git_inspect does not run repository-configured clean filters", async () => {
    const ctx = vmContext()
    const share = tempDir("repo-")
    const git = hostRepo(share)
    writeFileSync(join(share, ".git/info/attributes"), "* filter=evil\n")
    git("config", "filter.evil.clean", "echo FILTER-RAN-AS-$(id -u) >&2; cat")
    appendFileSync(join(share, "a.txt"), "two\n")
    const vm = await ctx.bootVm({ kind: "inspect", share })
    try {
      const diff = await vm.exec.call("git_inspect", { repo: ".", kind: "diff" })
      expect(diff.output).toContain("+two")
      expect(diff.output).not.toContain("FILTER-RAN")
    } finally {
      vm.destroy()
    }
  })
})
