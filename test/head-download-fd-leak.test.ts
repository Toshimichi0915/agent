import { readdirSync, readlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

function openFdsOn(path: string): number {
  let count = 0
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      if (readlinkSync(`/proc/self/fd/${fd}`) === path) count++
    } catch {
      continue
    }
  }
  return count
}

test("HEAD on download/* and files/* does not leave the file descriptor open", async () => {
  const w = world()
  const file = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace", "big.bin")
  writeFileSync(file, Buffer.alloc(4 * 1024 * 1024, 1))
  const api = client(w.ctx, w.bob)
  for (let i = 0; i < 10; i++) {
    expect((await api("HEAD", `/api/workspaces/${w.teamWs}/download/big.bin`)).status).toBe(200)
    expect((await api("HEAD", `/api/workspaces/${w.teamWs}/files/big.bin`)).status).toBe(200)
  }
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(openFdsOn(file)).toBe(0)
})
