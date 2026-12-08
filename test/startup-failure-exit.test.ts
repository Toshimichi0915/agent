import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

const MAIN = join(import.meta.dirname, "../src/daemon/main.ts")
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function home(name: string, config: unknown): string {
  const base = join(import.meta.dirname, "../.tmp")
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, "startup-"))
  roots.push(root)
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "hortusd.json"), JSON.stringify(config))
  return dir
}

const run = (dir: string) =>
  spawnSync(process.execPath, [MAIN], { env: { ...process.env, HORTUS_HOME: dir }, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" })

test("hortusd exits with a failure status when its configuration is invalid", () => {
  const result = run(home("bad-config", { console: { listen: "not-an-address" } }))
  expect(result.stderr).toContain("console.listen")
  expect(result.status).not.toBe(0)
})

test("hortusd refuses to start (and exits) when the home path is too long for the CLI socket", () => {
  const result = run(home("x".repeat(120), { console: { listen: "127.0.0.1:0" } }))
  expect(result.stderr).toContain("too long a path")
  expect(result.signal).toBeNull()
  expect(result.status).not.toBe(0)
})
