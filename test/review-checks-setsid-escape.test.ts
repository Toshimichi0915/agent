import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { createChecks } from "../src/exec/check.ts"
import { testContext } from "./helpers.ts"

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("a process the check moved into its own session does not outlive the run", async () => {
  const root = testContext().paths.home
  const workspace = join(root, "workspace")
  const secretsDir = join(root, "secrets")
  const tmpRoot = join(root, "tmp")
  for (const dir of [workspace, secretsDir, tmpRoot]) mkdirSync(dir, { recursive: true })
  const checks = createChecks({ workspace, secretsDir, tmpRoot, baseEnv: { PATH: process.env.PATH }, killWaitMs: 500 })
  const result = await checks.run_check(
    { runId: "run_setsid", secretsId: null, command: "setsid sleep 30 </dev/null >/dev/null 2>&1 & echo $!", cwd: ".", timeoutMs: 10_000 },
    new AbortController().signal,
  )
  const pid = Number(result.head.trim())
  expect(result.exitCode).toBe(0)
  await sleep(1000)
  const survived = alive(pid)
  if (survived) process.kill(pid, "SIGKILL")
  expect(survived).toBe(false)
})
