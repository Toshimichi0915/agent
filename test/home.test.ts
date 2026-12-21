import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { claimHome } from "../src/daemon/cli-server.ts"
import { createContext } from "../src/daemon/context.ts"
import { testContext, writeConfig } from "./helpers.ts"

test("the database's WAL and SHM files are private even when HORTUS_HOME already existed with a lax mode", () => {
  mkdirSync(join(import.meta.dirname, "../.tmp"), { recursive: true })
  const home = mkdtempSync(join(import.meta.dirname, "../.tmp/home-"))
  try {
    rmSync(home, { recursive: true })
    mkdirSync(home, { mode: 0o755 })
    writeConfig(home, {})
    const ctx = createContext(home)
    try {
      ctx.db.tx(() => ctx.db.run("INSERT INTO groups (id, name, created) VALUES ('g', 'g', 'now')"))
      for (const file of ["db.sqlite-wal", "db.sqlite-shm"]) expect((statSync(join(home, file)).mode & 0o077).toString(8)).toBe("0")
    } finally {
      ctx.db.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a second daemon on the same home is refused until the first one stops", async () => {
  const ctx = testContext()
  const first = await claimHome(ctx.paths)
  await expect(claimHome(ctx.paths)).rejects.toThrow("Another hortusd is already running")
  first.close()
  const next = await claimHome(ctx.paths)
  next.close()
})
