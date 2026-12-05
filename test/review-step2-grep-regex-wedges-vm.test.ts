import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { egressFor } from "../src/daemon/core/egress.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { IMAGE, reviewContext, vmsUsable } from "./review-step2-helpers.ts"

const vms: Vm[] = []
afterEach(() => {
  for (const vm of vms.splice(0)) vm.destroy()
})

async function boot(): Promise<Vm> {
  const ctx = reviewContext()
  ctx.config.vm.image_dir = IMAGE
  ctx.config.vm.mem_mb = 1024
  ctx.config.vm.scratch_mb = 1024
  ctx.config.workspaces.min_free_disk_mb = 0
  const share = join(ctx.paths.home, "ws")
  for (const dir of ["workspace", "cache", "uploads"]) mkdirSync(join(share, dir), { recursive: true })
  writeFileSync(join(share, "workspace", "minified.js"), `${"a".repeat(64)}!\n`)
  const vm = await ctx.bootVm({ kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
  vms.push(vm)
  return vm
}

async function stillAnswers(vm: Vm) {
  const listing = await vm.exec.call("ls", { path: "." }, AbortSignal.timeout(10_000)).then(
    (result) => result.entries.map((entry) => entry.name),
    (error: Error) => `ls failed: ${error.message}`,
  )
  expect(listing).toEqual(["minified.js"])
}

test.skipIf(!vmsUsable())("a Grep pattern that backtracks catastrophically can be cancelled and leaves the VM usable", { timeout: 120_000 }, async () => {
  const vm = await boot()
  await vm.exec.call("grep", { pattern: "^(a+)+$", path: "." }, AbortSignal.timeout(1000)).catch(() => {})
  await stillAnswers(vm)
})

test.skipIf(!vmsUsable())("a Glob pattern with many brace groups can be cancelled and leaves the VM usable", { timeout: 120_000 }, async () => {
  const vm = await boot()
  await vm.exec.call("glob", { pattern: "{a,b}".repeat(20), path: "." }, AbortSignal.timeout(1000)).catch(() => {})
  await stillAnswers(vm)
})
