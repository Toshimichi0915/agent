import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"
import { reviewContext } from "./review-step2-helpers.ts"

const openFds = () => readdirSync("/proc/self/fd").length

test("Clear cache empties a cache folder a guest made unreadable (chmod 000 /cache) and leaks no descriptor", async () => {
  const w = world(reviewContext())
  const fsPath = getWorkspace(w.ctx, w.teamWs)!.fs_path
  const cache = join(fsPath, "cache")
  mkdirSync(join(cache, "npm"), { recursive: true })
  writeFileSync(join(cache, "npm", "big.tgz"), "x".repeat(4096))
  chmodSync(cache, 0o000)

  const api = client(w.ctx, w.bob)
  const before = openFds()
  const res = await api("POST", `/api/workspaces/${w.teamWs}/cache/clear`)
  const leaked = openFds() - before
  chmodSync(cache, 0o700)

  expect({ status: res.status, leaked }).toEqual({ status: 200, leaked: 0 })
  expect(readdirSync(join(cache, "npm"))).toEqual([])
})
