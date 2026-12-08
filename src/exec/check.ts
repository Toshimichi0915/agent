import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { CHECK_OUTPUT_HEAD, CHECK_OUTPUT_TAIL, SYNC_TIMEOUT_MS, trimUtf8End, trimUtf8Start } from "../shared/exec.ts"
import { mergeStorage, replaceFile, safeId } from "./secrets.ts"
import type { Handlers } from "./tools.ts"

export type CheckEnv = {
  workspace: string
  secretsDir: string
  tmpRoot: string
  baseEnv: NodeJS.ProcessEnv
  killWaitMs?: number
  killAllWhenIdle?: boolean
}

const DRAIN_GRACE_MS = 200

const under = (path: string, root: string) => path === root || path.startsWith(root + sep)

function kill(pid: number): boolean {
  try {
    process.kill(pid, "SIGKILL")
    return true
  } catch {
    return false
  }
}

function processesOf(marker: string | null): number[] {
  const pids: number[] = []
  for (const name of readdirSync("/proc")) {
    const pid = Number(name)
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue
    try {
      if (marker === null || readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(marker)) pids.push(pid)
    } catch {
      continue
    }
  }
  return pids
}

export function createChecks(env: CheckEnv) {
  const dirOf = (id: string) => join(env.secretsDir, "check", safeId(id, "schedule id"))

  function folder(cwd: string): string {
    const root = realpathSync(env.workspace)
    const wanted = resolve(root, cwd)
    if (!under(wanted, root)) throw new Error(`The check folder "${cwd}" is outside /workspace. Change the check's folder in the schedule.`)
    let real: string
    try {
      real = realpathSync(wanted)
    } catch {
      throw new Error(`The check folder "${cwd}" does not exist in /workspace. Create it, or change the check's folder in the schedule.`)
    }
    if (!under(real, root)) throw new Error(`The check folder "${cwd}" leads outside /workspace through a link. Change the check's folder in the schedule.`)
    if (!statSync(real).isDirectory()) throw new Error(`The check folder "${cwd}" is a file, not a folder. Change the check's folder in the schedule.`)
    return real
  }

  function secretEnv(id: string | null): Record<string, string> {
    if (!id) return {}
    const dir = dirOf(id)
    const vars: Record<string, string> = {}
    if (existsSync(join(dir, "env.json"))) {
      for (const { key, value } of JSON.parse(readFileSync(join(dir, "env.json"), "utf8")) as { key: string; value: string }[]) vars[key] = value
    }
    if (existsSync(join(dir, "storageState.json"))) vars.HORTUS_STORAGE_STATE = join(dir, "storageState.json")
    return vars
  }

  let inFlight = 0

  async function reap(group: number | undefined, marker: string): Promise<void> {
    const deadline = Date.now() + (env.killWaitMs ?? 3000)
    while (Date.now() < deadline) {
      const everyone = env.killAllWhenIdle && inFlight === 0
      let alive = group !== undefined && kill(-group)
      for (const pid of processesOf(everyone ? null : marker)) alive = kill(pid) || alive
      if (!alive) return
      await sleep(10)
    }
  }

  const handlers: Pick<Handlers, "check_secrets" | "check_forget" | "run_check" | "sync"> = {
    check_secrets({ id, env: vars, storage }) {
      const dir = dirOf(id)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      replaceFile(join(dir, "env.json"), JSON.stringify(vars))
      if (storage.length) replaceFile(join(dir, "storageState.json"), JSON.stringify(mergeStorage(storage as Parameters<typeof mergeStorage>[0])))
      else rmSync(join(dir, "storageState.json"), { force: true })
      return { ok: true }
    },

    check_forget({ id }) {
      rmSync(dirOf(id), { recursive: true, force: true })
      return { ok: true }
    },

    async run_check({ runId, secretsId, command, cwd, timeoutMs }, signal) {
      const tmp = join(env.tmpRoot, `hortus-check-${safeId(runId, "run id")}`)
      const marker = `HORTUS_CHECK_RUN=${runId}`
      const variables = { ...env.baseEnv, ...secretEnv(secretsId), TMPDIR: tmp, HORTUS_CHECK_RUN: runId }
      const where = folder(cwd)
      rmSync(tmp, { recursive: true, force: true })
      mkdirSync(tmp, { mode: 0o700 })
      const child = spawn("/bin/sh", ["-c", command], { cwd: where, env: variables, detached: true, stdio: ["ignore", "pipe", "pipe"] })
      inFlight++
      const head: Buffer[] = []
      let headBytes = 0
      let tail = Buffer.alloc(0)
      let omitted = 0
      const collect = (chunk: Buffer) => {
        const room = CHECK_OUTPUT_HEAD - headBytes
        if (room > 0) {
          head.push(chunk.subarray(0, room))
          headBytes += Math.min(room, chunk.length)
        }
        if (chunk.length <= room) return
        const joined = Buffer.concat([tail, chunk.subarray(Math.max(room, 0))])
        const cut = Math.max(0, joined.length - CHECK_OUTPUT_TAIL)
        omitted += cut
        tail = joined.subarray(cut)
      }
      let timedOut = false
      const stop = () => {
        if (!kill(-child.pid!)) child.kill("SIGKILL")
      }
      const timer = setTimeout(() => {
        timedOut = true
        stop()
      }, timeoutMs)
      signal.addEventListener("abort", stop, { once: true })
      child.stdout.on("data", collect)
      child.stderr.on("data", collect)
      try {
        const [exitCode, exitSignal] = await new Promise<[number | null, string | null]>((done, fail) => {
          child.once("error", fail)
          child.once("exit", (code, sig) => {
            const settle = () => done([code, sig])
            const grace = setTimeout(settle, DRAIN_GRACE_MS)
            child.once("close", () => {
              clearTimeout(grace)
              settle()
            })
          })
        })
        if (signal.aborted) throw new Error("The check was cancelled.")
        const first = Buffer.concat(head)
        if (!omitted) return { exitCode, signal: exitSignal, timedOut, head: Buffer.concat([first, tail]).toString("utf8"), tail: "", omittedBytes: 0 }
        const start = trimUtf8End(first)
        const end = trimUtf8Start(tail)
        const omittedBytes = omitted + first.length - start.length + tail.length - end.length
        return { exitCode, signal: exitSignal, timedOut, head: start.toString("utf8"), tail: end.toString("utf8"), omittedBytes }
      } finally {
        clearTimeout(timer)
        signal.removeEventListener("abort", stop)
        child.stdout.destroy()
        child.stderr.destroy()
        inFlight--
        await reap(child.pid, marker)
        rmSync(tmp, { recursive: true, force: true })
      }
    },

    sync() {
      spawnSync("sync", { timeout: SYNC_TIMEOUT_MS, stdio: "ignore" })
      return { ok: true }
    },
  }
  return handlers
}
