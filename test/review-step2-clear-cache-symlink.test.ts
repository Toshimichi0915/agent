import { mkdirSync, readdirSync, renameSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"
import { reviewContext, tempDir } from "./review-step2-helpers.ts"

test("Clear cache never creates folders through a cache bucket a guest replaced with a symlink", async () => {
  const w = world(reviewContext())
  const fsPath = getWorkspace(w.ctx, w.teamWs)!.fs_path
  const outside = tempDir("outside-")
  mkdirSync(join(outside, "victim"))
  renameSync(join(fsPath, "cache"), join(fsPath, "cache-moved"))
  symlinkSync(join(outside, "victim"), join(fsPath, "cache"))

  const api = client(w.ctx, w.bob)
  await api("POST", `/api/workspaces/${w.teamWs}/cache/clear`)

  expect(readdirSync(join(outside, "victim"))).toEqual([])
})
