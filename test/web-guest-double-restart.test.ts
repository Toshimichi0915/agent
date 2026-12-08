import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createWebHost } from "../src/exec/web.ts"
import { testContext } from "./helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { freePort, until } from "./web-helpers.ts"

const lines = (path: string) => {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
  } catch {
    return []
  }
}

const alive = (pid: number) => {
  try {
    return !readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.startsWith("Z")
  } catch {
    return false
  }
}

test("two restarts of the same app at once leave exactly one copy of it running", async () => {
  const ctx = testContext()
  const workspace = join(ctx.paths.home, "ws")
  const secretsDir = join(ctx.paths.home, "secrets")
  mkdirSync(workspace, { recursive: true })
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
  const pids = join(workspace, "pids")
  const host = createWebHost({ workspace, secretsDir, baseEnv: { PATH: process.env.PATH }, emit: () => {}, graceMs: 500, probeMs: 30 })
  cleanup(() => host.web_shutdown())
  const site = { id: "site_a", port: await freePort(), command: `echo $$ >> ${pids}; exec sleep 600`, cwd: ".", env: {} }
  await host.web_sites({ sites: [site] })
  await until(() => lines(pids).length === 1, "the first copy")
  const signal = new AbortController().signal
  await Promise.all([host.web_restart({ id: site.id, waitMs: 200 }, signal), host.web_restart({ id: site.id, waitMs: 200 }, signal)])
  await until(() => lines(pids).length >= 2, "the restart")
  const running = lines(pids).map(Number).filter(alive)
  cleanup(() => running.forEach((pid) => alive(pid) && process.kill(pid, "SIGKILL")))
  expect(running.length).toBe(1)
})
