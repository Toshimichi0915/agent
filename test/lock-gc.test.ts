import { spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { claimHome } from "../src/daemon/cli-server.ts"
import { resolvePaths } from "../src/daemon/paths.ts"

const MAIN = join(import.meta.dirname, "../src/daemon/main.ts")
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

test("a running hortusd keeps its home lock after a garbage collection", async () => {
  const base = join(import.meta.dirname, "../.tmp")
  mkdirSync(base, { recursive: true })
  const home = mkdtempSync(join(base, "lockgc-"))
  cleanup.push(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, "hortusd.json"), JSON.stringify({ console: { listen: "127.0.0.1:0" }, ssh: { listen: "127.0.0.1:0" } }))

  // A preload that just runs V8's garbage collector every 100 ms, as the daemon's own heap growth eventually would.
  const gc = "data:text/javascript,setInterval(()=>globalThis.gc(),100).unref()"
  const daemon: ChildProcess = spawn(process.execPath, ["--expose-gc", "--import", gc, MAIN], {
    env: { ...process.env, HORTUS_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  })
  cleanup.push(() => daemon.kill("SIGKILL"))
  await new Promise<void>((resolve, reject) => {
    let out = ""
    daemon.stdout!.on("data", (chunk) => {
      out += chunk
      if (out.includes("hortusd listening")) resolve()
    })
    daemon.on("exit", (code) => reject(new Error(`hortusd exited with ${code}`)))
  })
  await new Promise((resolve) => setTimeout(resolve, 1_000))

  let second: { close(): void } | undefined
  try {
    second = await claimHome(resolvePaths(home))
  } catch (error) {
    expect((error as Error).message).toContain("Another hortusd is already running")
  }
  second?.close()
  expect(second, "a second daemon could claim the home of a running hortusd").toBeUndefined()
}, 20_000)
