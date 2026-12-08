import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import type { FileListing } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

const restore: string[] = []
afterEach(() => {
  for (const dir of restore.splice(0)) chmodSync(dir, 0o755)
})

// `chmod -R 644 project` (a common slip that also strips the folders' x bit) leaves a folder hortus
// can open and read names from but cannot lstat anything in. The listing then drops every entry
// whose lstat fails and answers 200 with an empty, untruncated listing, so the Explorer shows a
// full folder as empty with nothing saying why, while the usage meter still counts its files.
// DECISIONS.md promises `403 unreadable` when permissions keep the daemon out.
test("a folder whose entries the daemon cannot look at is not listed as empty", async () => {
  const w = world()
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  mkdirSync(join(root, "project/src"), { recursive: true })
  writeFileSync(join(root, "project/README.md"), "# hello\n")
  writeFileSync(join(root, "project/src/main.ts"), "export {}\n")
  chmodSync(join(root, "project"), 0o644)
  restore.push(join(root, "project"))

  const response = await client(w.ctx, w.bob)("GET", `/api/workspaces/${w.teamWs}/files/project`)
  if (response.status === 200) {
    const listing = (await response.json()) as FileListing
    expect(listing.entries.map((entry) => entry.name).sort()).toEqual(["README.md", "src"])
  } else {
    expect(response.status).toBe(403)
  }
})
