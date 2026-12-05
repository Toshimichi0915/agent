import { execFileSync } from "node:child_process"
import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { workspaceUsage } from "../src/daemon/core/disk.ts"
import { clearCache } from "../src/daemon/core/files.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"
import { reviewContext, tempDir } from "./review-step2-helpers.ts"

function deepTree(root: string, depth: number) {
  let fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY)
  for (let i = 0; i < depth; i++) {
    mkdirSync(`/proc/self/fd/${fd}/d`)
    const next = openSync(`/proc/self/fd/${fd}/d`, constants.O_RDONLY | constants.O_DIRECTORY)
    closeSync(fd)
    fd = next
  }
  closeSync(fd)
}

test("Clear /cache recovers a cache holding a deeply nested tree the guest created", async () => {
  const w = world(reviewContext())
  const cache = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "cache")
  deepTree(join(cache, "npm"), 8000)
  try {
    await clearCache(w.ctx, w.bob, w.teamWs)
    expect(readdirSync(join(cache, "npm"))).toEqual([])
  } finally {
    execFileSync("rm", ["-rf", cache])
  }
})

test("Explorer delete removes a file inside a read-only (0555) directory", async () => {
  const w = world(reviewContext())
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  mkdirSync(join(root, "gomod"))
  writeFileSync(join(root, "gomod/mod.go"), "package x\n")
  chmodSync(join(root, "gomod"), 0o555)
  const res = await client(w.ctx, w.bob)("DELETE", `/api/workspaces/${w.teamWs}/files/gomod/mod.go`)
  chmodSync(join(root, "gomod"), 0o755)
  expect(res.status).toBe(200)
  expect(existsSync(join(root, "gomod/mod.go"))).toBe(false)
})

test("the usage walker does not follow a bucket that was replaced by a symlink (O_NOFOLLOW monitor)", async () => {
  const w = world(reviewContext())
  const fsPath = getWorkspace(w.ctx, w.teamWs)!.fs_path
  const outside = tempDir("outside-")
  writeFileSync(join(outside, "host-file.bin"), Buffer.alloc(4 * 1024 * 1024, 1))
  rmSync(join(fsPath, "uploads"), { recursive: true })
  symlinkSync(outside, join(fsPath, "uploads"))
  expect((await workspaceUsage(w.ctx, getWorkspace(w.ctx, w.teamWs)!, 0)).uploads).toBe(0)
})
