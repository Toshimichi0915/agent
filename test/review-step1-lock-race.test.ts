import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { claimHome } from "../src/daemon/cli-server.ts"
import { resolvePaths } from "../src/daemon/paths.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("two daemons starting together after a crash do not both claim the home", async () => {
  const base = join(import.meta.dirname, "../.tmp")
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, "lockrace-"))
  roots.push(root)
  const paths = resolvePaths(join(root, "home"))
  const lockPath = join(paths.home, "run", "daemon.lock")
  mkdirSync(join(paths.home, "run"), { recursive: true })
  try {
    execFileSync("node", ["-e", `new (require("better-sqlite3"))(${JSON.stringify(lockPath)}).exec("BEGIN EXCLUSIVE"); process.kill(process.pid, "SIGKILL")`], {
      stdio: "ignore",
      cwd: join(import.meta.dirname, ".."),
    })
  } catch (error) {
    expect((error as { signal?: string }).signal).toBe("SIGKILL")
  }
  expect(existsSync(lockPath)).toBe(true)

  const results = await Promise.allSettled([claimHome(paths), claimHome(paths)])
  for (const r of results) if (r.status === "fulfilled") r.value.close()
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
})
