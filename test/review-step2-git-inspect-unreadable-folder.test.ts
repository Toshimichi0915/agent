import { chmodSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { gitInspect } from "../src/daemon/core/inspect.ts"
import { world } from "./helpers.ts"
import { reviewContext } from "./review-step2-helpers.ts"

test("git status on a repo beneath a folder hortus can't open answers like the Explorer instead of booting a VM", async () => {
  const w = world(reviewContext())
  const booted: unknown[] = []
  w.ctx.bootVm = async (spec) => {
    booted.push(spec)
    throw new Error("EACCES: permission denied, realpath '/workspace/locked/repo'")
  }
  const locked = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace", "locked")
  mkdirSync(join(locked, "repo"), { recursive: true })
  chmodSync(locked, 0o000)
  try {
    const error = await gitInspect(w.ctx, w.bob, w.teamWs, "locked/repo", "status").then(
      () => null,
      (e: { status?: number; code?: string }) => e,
    )
    expect(booted).toEqual([])
    expect(error).toMatchObject({ status: 403, code: "unreadable" })
  } finally {
    chmodSync(locked, 0o700)
  }
})
