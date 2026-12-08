import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

test("`hortus init` reads the username and password from piped stdin instead of silently exiting 0", () => {
  const root = join(import.meta.dirname, "../.tmp")
  mkdirSync(root, { recursive: true })
  const home = mkdtempSync(join(root, "cli-init-"))
  const run = () =>
    spawnSync(process.execPath, [join(import.meta.dirname, "../src/cli/main.ts"), "init"], {
      input: "admin\nlong-enough-password\n",
      env: { ...process.env, HORTUS_HOME: home },
      encoding: "utf8",
      timeout: 15_000,
    })
  let result: ReturnType<typeof run>
  try {
    result = run()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  expect(result.stderr).toContain("hortusd is not running")
  expect(result.status).toBe(1)
})
