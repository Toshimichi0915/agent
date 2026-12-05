import { closeSync, mkdirSync, openSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { admitWorkspaceVm } from "../src/daemon/core/disk.ts"
import { world } from "./helpers.ts"
import { reviewContext } from "./review-step2-helpers.ts"

test("a directory of 400,000 empty files counts against a 64 MB quota and does not freeze hortusd while it is measured", { timeout: 120_000 }, async () => {
  const w = world(reviewContext())
  w.ctx.db.run("UPDATE workspaces SET quota_mb = 64 WHERE id = ?", w.teamWs)
  const ws = getWorkspace(w.ctx, w.teamWs)!
  const dir = join(ws.fs_path, "workspace", "many")
  mkdirSync(dir)
  for (let i = 0; i < 400_000; i++) closeSync(openSync(join(dir, `f${i}`), "w"))

  let longestGap = 0
  let last = performance.now()
  const ticker = setInterval(() => {
    const now = performance.now()
    longestGap = Math.max(longestGap, now - last)
    last = now
  }, 5)
  try {
    await expect(admitWorkspaceVm(w.ctx, ws)).rejects.toMatchObject({ status: 507, code: "quota_exceeded" })
    await new Promise((resolve) => setTimeout(resolve, 20))
  } finally {
    clearInterval(ticker)
  }
  expect(longestGap).toBeLessThan(150)
})
