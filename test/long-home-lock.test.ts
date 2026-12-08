import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { assertSocketPath, claimHome } from "../src/daemon/cli-server.ts"
import { resolvePaths } from "../src/daemon/paths.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("two daemons on two different homes with long paths do not refuse each other", async () => {
  const base = join(import.meta.dirname, "../.tmp")
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, "lock-"))
  roots.push(root)
  const deep = join(root, "h".repeat(60 - root.length))
  const first = resolvePaths(join(deep, "home-one"))
  const second = resolvePaths(join(deep, "home-two"))
  mkdirSync(first.home, { recursive: true })
  mkdirSync(second.home, { recursive: true })

  const one = await claimHome(first)
  try {
    const two = await claimHome(second)
    two.close()
  } finally {
    one.close()
  }
  expect(() => assertSocketPath(second)).not.toThrow()
  expect(second.home.length).toBeGreaterThan(60)
})
