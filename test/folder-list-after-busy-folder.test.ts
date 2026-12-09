import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { workspaceFolders } from "../src/daemon/core/library.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("a top-level folder full of files doesn't hide the top-level folders after it from the folder list", async () => {
  const w = engineWorld([say("ok")])
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  mkdirSync(join(root, "assets"), { recursive: true })
  for (let i = 0; i < 2100; i++) writeFileSync(join(root, "assets", `img${i}.png`), "x")
  mkdirSync(join(root, "src"), { recursive: true })
  const folders = await workspaceFolders(w.ctx, w.alice, w.teamWs)
  expect(folders.map((folder) => folder.path)).toEqual(["assets", "src"])
})
