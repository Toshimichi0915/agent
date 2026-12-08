import { existsSync, mkdirSync, statSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createChecks } from "../src/exec/check.ts"
import { testContext } from "./helpers.ts"
import { until } from "./web-helpers.ts"

const none = new AbortController().signal

function guest() {
  const root = testContext().paths.home
  const workspace = join(root, "workspace")
  const secretsDir = join(root, "secrets")
  const tmpRoot = join(root, "tmp")
  for (const dir of [workspace, secretsDir, tmpRoot]) mkdirSync(dir, { recursive: true })
  const checks = createChecks({ workspace, secretsDir, tmpRoot, baseEnv: { PATH: process.env.PATH, TMPDIR: "/base", TOKEN: "base" } })
  const run = (command: string, options: { cwd?: string; secretsId?: string | null; timeoutMs?: number; signal?: AbortSignal; runId?: string } = {}) =>
    Promise.resolve(
      checks.run_check(
        { runId: options.runId ?? "run_1", secretsId: options.secretsId ?? null, command, cwd: options.cwd ?? ".", timeoutMs: options.timeoutMs ?? 10_000 },
        options.signal ?? none,
      ),
    ).then((result) => ({ ...result, output: result.head + result.tail }))
  return { checks, run, workspace, secretsDir, tmpRoot }
}

test("a check runs in its folder with a fresh private TMPDIR that is removed when it ends", async () => {
  const g = guest()
  mkdirSync(join(g.workspace, "app"))
  const result = await g.run('pwd; echo "$TMPDIR"; stat -c %a "$TMPDIR"; exit 3', { cwd: "app", runId: "run_tmp" })
  const [cwd, tmp, mode] = result.output.trim().split("\n")
  expect(result).toMatchObject({ exitCode: 3, signal: null, timedOut: false })
  expect(cwd).toBe(join(g.workspace, "app"))
  expect(tmp).toBe(join(g.tmpRoot, "hortus-check-run_tmp"))
  expect(mode).toBe("700")
  expect(existsSync(tmp!)).toBe(false)
})

test("credential env overrides the base env, but never TMPDIR or HORTUS_STORAGE_STATE", async () => {
  const g = guest()
  g.checks.check_secrets(
    {
      id: "sch_1",
      env: [
        { key: "TOKEN", value: "from-credential" },
        { key: "TMPDIR", value: "/evil" },
        { key: "HORTUS_STORAGE_STATE", value: "/evil.json" },
      ],
      storage: [
        { cookies: [{ name: "sid", value: "one", domain: "a.test", path: "/" }], origins: [] },
        { cookies: [{ name: "sid", value: "two", domain: "a.test", path: "/" }], origins: [] },
      ],
    },
    none,
  )
  const dir = join(g.secretsDir, "check", "sch_1")
  expect(statSync(join(dir, "env.json")).mode & 0o777).toBe(0o400)
  expect(statSync(join(dir, "storageState.json")).mode & 0o777).toBe(0o400)

  const result = await g.run('echo "$TOKEN $TMPDIR $HORTUS_STORAGE_STATE"; cat "$HORTUS_STORAGE_STATE"', { secretsId: "sch_1", runId: "run_env" })
  const [vars, state] = result.output.trim().split("\n")
  expect(vars).toBe(`from-credential ${join(g.tmpRoot, "hortus-check-run_env")} ${join(dir, "storageState.json")}`)
  expect(JSON.parse(state!).cookies).toEqual([{ name: "sid", value: "two", domain: "a.test", path: "/" }])

  expect((await g.run('echo "$TOKEN"')).output).toBe("base\n")
  g.checks.check_forget({ id: "sch_1" }, none)
  expect(existsSync(dir)).toBe(false)
  expect(() => g.checks.check_secrets({ id: "../escape", env: [], storage: [] }, none)).toThrow(/not a valid schedule id/)
})

test("every process the check started is killed when it ends", async () => {
  const g = guest()
  const result = await g.run("sleep 30 & echo $!")
  const pid = Number(result.output.trim())
  expect(result.exitCode).toBe(0)
  await until(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  }, "the background process to die")
})

test("a check that outlives its time limit is killed and reported as timed out", async () => {
  const g = guest()
  const started = Date.now()
  const result = await g.run("echo started; sleep 30", { timeoutMs: 300 })
  expect(result).toMatchObject({ timedOut: true, exitCode: null, signal: "SIGKILL", output: "started\n" })
  expect(Date.now() - started).toBeLessThan(5000)
})

test("cancelling a check kills it and fails the call", async () => {
  const g = guest()
  const abort = new AbortController()
  const running = g.run("sleep 30", { signal: abort.signal })
  setTimeout(() => abort.abort(), 100)
  await expect(running).rejects.toThrow(/cancelled/)
})

test("output keeps the first 4 KB and the last 12 KB", async () => {
  const g = guest()
  const result = await g.run(`head -c 10000 /dev/zero | tr '\\0' a; head -c 30000 /dev/zero | tr '\\0' b; printf end`)
  expect(result.head).toBe("a".repeat(4096))
  expect(result.omittedBytes).toBe(23619)
  expect(result.tail).toBe("b".repeat(12 * 1024 - 3) + "end")
})

test("a check folder outside /workspace, through a symlink or missing is refused", async () => {
  const g = guest()
  symlinkSync("/", join(g.workspace, "out"))
  await expect(g.run("true", { cwd: "../x" })).rejects.toThrow(/outside \/workspace/)
  await expect(g.run("true", { cwd: "out" })).rejects.toThrow(/leads outside \/workspace/)
  await expect(g.run("true", { cwd: "missing" })).rejects.toThrow(/does not exist/)
})
