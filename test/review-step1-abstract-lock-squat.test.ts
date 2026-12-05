import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { sha256hex } from "../src/daemon/crypto.ts"

const MAIN = join(import.meta.dirname, "../src/daemon/main.ts")
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn()
})

test("a process that is not hortusd cannot stop hortusd from starting by squatting the abstract lock name", async () => {
  const base = join(import.meta.dirname, "../.tmp")
  mkdirSync(base, { recursive: true })
  const home = mkdtempSync(join(base, "squat-"))
  cleanup.push(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, "hortusd.json"), JSON.stringify({ console: { listen: "127.0.0.1:0" }, ssh: { listen: "127.0.0.1:0" } }))

  // Abstract Unix sockets have no file permissions: any local user who can guess the home path can bind this name.
  const squatter: Server = await new Promise((resolve) => {
    const server = createServer()
    server.listen(`\0hortusd:${sha256hex(realpathSync(home))}`, () => resolve(server))
  })
  cleanup.push(() => squatter.close())

  const result = spawnSync(process.execPath, [MAIN], { env: { ...process.env, HORTUS_HOME: home }, encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL" })
  expect(result.stderr).not.toContain("Another hortusd is already running")
  expect(result.stdout).toContain("hortusd listening")
})
