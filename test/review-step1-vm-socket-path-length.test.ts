import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { resolvePaths } from "../src/daemon/paths.ts"

const MAIN = join(import.meta.dirname, "../src/daemon/main.ts")
const MAX_SOCKET_PATH = 107
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("hortusd refuses a home whose per-VM virtiofsd socket path would be too long, not only the CLI socket", () => {
  const base = join(import.meta.dirname, "../.tmp")
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, "vmsock-"))
  roots.push(root)
  const home = join(root, "h".repeat(90 - root.length - 1))
  mkdirSync(home)
  writeFileSync(join(home, "hortusd.json"), JSON.stringify({ console: { listen: "127.0.0.1:0" }, ssh: { listen: "127.0.0.1:0" } }))

  const paths = resolvePaths(home)
  // vm.ts bootVm: join(paths.vmRun, newId("vm"), "fs.sock"); newId("vm") is "vm_" + 12 characters.
  const vmSocket = join(paths.vmRun, `vm_${"x".repeat(12)}`, "fs.sock")
  expect(Buffer.byteLength(paths.cliSock)).toBeLessThanOrEqual(MAX_SOCKET_PATH)
  expect(Buffer.byteLength(vmSocket)).toBeGreaterThan(MAX_SOCKET_PATH)

  const result = spawnSync(process.execPath, [MAIN], { env: { ...process.env, HORTUS_HOME: home }, encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL" })
  expect(result.stderr).toContain("too long a path")
  expect(result.status).not.toBe(0)
})
