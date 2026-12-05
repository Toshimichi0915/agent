import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { egressFor } from "../src/daemon/core/egress.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { IMAGE, reviewContext, vmsUsable } from "./review-step2-helpers.ts"

const vms: Vm[] = []
afterEach(() => {
  for (const vm of vms.splice(0)) vm.destroy()
})

test.skipIf(!vmsUsable())("the Write tool stores large non-ASCII content byte-for-byte in a real VM", { timeout: 120_000 }, async () => {
  const ctx = reviewContext()
  ctx.config.vm.image_dir = IMAGE
  ctx.config.vm.mem_mb = 1024
  ctx.config.vm.scratch_mb = 1024
  ctx.config.workspaces.min_free_disk_mb = 0
  const share = join(ctx.paths.home, "ws")
  for (const dir of ["workspace", "cache", "uploads"]) mkdirSync(join(share, dir), { recursive: true })
  const vm = await ctx.bootVm({ kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
  vms.push(vm)
  const content = "日本語のテキスト。".repeat(20_000)
  await vm.exec.call("write", { path: "jp.txt", content })
  const stored = readFileSync(join(share, "workspace", "jp.txt"), "utf8")
  expect(stored.match(/�/g)?.length ?? 0).toBe(0)
  expect(stored === content).toBe(true)
})
