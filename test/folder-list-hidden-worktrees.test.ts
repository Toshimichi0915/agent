import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { workspaceFolders } from "../src/daemon/core/library.ts"
import { engineWorld } from "./engine-helpers.ts"

test("git worktrees kept in a hidden folder such as .worktrees are offered as working folders", async () => {
  const w = engineWorld()
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  mkdirSync(join(root, "app"), { recursive: true })
  writeFileSync(join(root, "app/.git"), "")
  mkdirSync(join(root, ".worktrees/feat-a"), { recursive: true })
  writeFileSync(join(root, ".worktrees/feat-a/.git"), "gitdir: /workspace/app/.git/worktrees/feat-a\n")
  const folders = await workspaceFolders(w.ctx, w.alice, w.teamWs)
  expect(folders).toContainEqual({ path: ".worktrees/feat-a", git: true })
})
