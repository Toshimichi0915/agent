import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { loadOrCreateMasterKey } from "../src/daemon/crypto.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("a temp key left by a crashed daemon with the same pid (e.g. pid 1 in a container) does not stop the next start", () => {
  const base = join(import.meta.dirname, "../.tmp")
  mkdirSync(base, { recursive: true })
  const home = mkdtempSync(join(base, "mkey-"))
  roots.push(home)
  const path = join(home, "master.key")
  writeFileSync(`${path}.${process.pid}.tmp`, Buffer.alloc(32))
  expect(loadOrCreateMasterKey(path)).toHaveLength(32)
})
