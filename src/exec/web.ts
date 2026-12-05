import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { join, sep } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import type { ExecEvent, GuestSite, SiteStatus } from "../shared/exec.ts"

export type WebEnv = {
  workspace: string
  secretsDir: string
  baseEnv: NodeJS.ProcessEnv
  emit(event: ExecEvent): void
  graceMs?: number
  probeMs?: number
  backoffMs?: number[]
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000]
const STABLE_MS = 60_000
const CRASH_WINDOW_MS = 5 * 60_000
const CRASH_LOOP = 5
const LOG_BYTES_PER_S = 256 * 1024

type Site = {
  config: GuestSite
  key: string
  child: ChildProcess | null
  group: number | null
  status: SiteStatus
  crashes: number[]
  startedAt: number
  timer: NodeJS.Timeout | null
  probe: NodeJS.Timeout | null
  stopping: Promise<void> | null
  restarting: Promise<void> | null
  removed: boolean
  log: { budget: number; refilled: number; dropped: number }
}

const signature = (site: GuestSite) => JSON.stringify([site.port, site.command, site.cwd, site.env])

export function dialLoopback(port: number): Promise<import("node:net").Socket> {
  const attempt = (host: string) =>
    new Promise<import("node:net").Socket>((resolve, reject) => {
      const socket = connect({ host, port })
      socket.once("connect", () => resolve(socket)).once("error", reject)
    })
  return attempt("127.0.0.1").catch((error: NodeJS.ErrnoException) => (error.code === "ECONNREFUSED" ? attempt("::1") : Promise.reject(error)))
}

function groupAlive(group: number): boolean {
  try {
    process.kill(-group, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

function signalGroup(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-group, signal)
  } catch {
    return
  }
}

async function waitGone(group: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (groupAlive(group)) {
    if (Date.now() >= until) return false
    await sleep(50)
  }
  return true
}

export function createWebHost(env: WebEnv) {
  const sites = new Map<string, Site>()
  const graceMs = env.graceMs ?? 5000
  const probeMs = env.probeMs ?? 300
  const backoff = env.backoffMs ?? BACKOFF_MS

  const report = (site: Site) => env.emit({ event: "site", id: site.config.id, ...site.status })

  function setStatus(site: Site, status: SiteStatus) {
    site.status = status
    if (!site.removed) report(site)
  }

  function log(site: Site, stream: "out" | "err", text: string) {
    const now = Date.now()
    const bytes = Buffer.byteLength(text)
    site.log.budget = Math.min(LOG_BYTES_PER_S, site.log.budget + ((now - site.log.refilled) / 1000) * LOG_BYTES_PER_S)
    site.log.refilled = now
    if (bytes > site.log.budget) {
      site.log.dropped += bytes
      return
    }
    site.log.budget -= bytes
    if (site.log.dropped) {
      env.emit({ event: "log", id: site.config.id, stream: "err", text: `[... ${site.log.dropped} bytes dropped ...]\n` })
      site.log.dropped = 0
    }
    env.emit({ event: "log", id: site.config.id, stream, text })
  }

  function folder(cwd: string): string {
    const root = realpathSync(env.workspace)
    const path = realpathSync(join(root, cwd))
    if (path !== root && !path.startsWith(root + sep)) throw new Error(`The folder ${cwd} leads outside /workspace.`)
    if (!statSync(path).isDirectory()) throw new Error(`/workspace/${cwd} is not a folder.`)
    return path
  }

  function writeEnv(site: Site): string {
    const dir = join(env.secretsDir, "web", site.config.id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, "env.json")
    const temp = `${file}.tmp`
    rmSync(temp, { force: true })
    writeFileSync(temp, JSON.stringify(site.config.env), { mode: 0o400 })
    renameSync(temp, file)
    return file
  }

  function startProbe(site: Site) {
    const tick = () => {
      site.probe = null
      if (site.removed || !site.child || site.status.state !== "starting") return
      dialLoopback(site.config.port).then(
        (socket) => {
          socket.destroy()
          if (site.child && site.status.state === "starting") setStatus(site, { state: "running", exitCode: null, signal: null })
        },
        () => {
          if (site.child && site.status.state === "starting") site.probe = setTimeout(tick, probeMs)
        },
      )
    }
    site.probe = setTimeout(tick, 0)
  }

  function start(site: Site) {
    if (site.removed) return
    site.timer = null
    let cwd: string
    try {
      cwd = folder(site.config.cwd)
      writeEnv(site)
    } catch (error) {
      log(site, "err", `hortus: the app could not start: ${(error as Error).message}\n`)
      return crashed(site, { state: "exited", exitCode: null, signal: null })
    }
    const childEnv: Record<string, string> = {}
    for (const [key, value] of Object.entries(env.baseEnv)) if (value !== undefined && !key.startsWith("HORTUS_")) childEnv[key] = value
    Object.assign(childEnv, site.config.env, { PORT: String(site.config.port) })
    const child = spawn("/bin/sh", ["-c", site.config.command], { cwd, env: childEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    site.child = child
    site.group = child.pid ?? null
    site.startedAt = Date.now()
    setStatus(site, { state: "starting", exitCode: null, signal: null })
    child.stdout.setEncoding("utf8").on("data", (text: string) => log(site, "out", text))
    child.stderr.setEncoding("utf8").on("data", (text: string) => log(site, "err", text))
    child.once("error", (error) => log(site, "err", `hortus: the app could not start: ${error.message}\n`))
    child.once("exit", (code, signal) => {
      if (site.child !== child) return
      site.child = null
      if (site.probe) clearTimeout(site.probe)
      site.probe = null
      if (site.stopping) return
      if (site.group) signalGroup(site.group, "SIGKILL")
      crashed(site, { state: "exited", exitCode: code, signal: signal?.replace(/^SIG/, "") ?? null })
    })
    startProbe(site)
  }

  function crashed(site: Site, status: SiteStatus) {
    const now = Date.now()
    if (now - site.startedAt >= STABLE_MS) site.crashes = []
    site.crashes = [...site.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now]
    if (site.crashes.length >= CRASH_LOOP) return setStatus(site, { ...status, state: "crash_loop" })
    setStatus(site, status)
    site.timer = setTimeout(() => start(site), backoff[Math.min(site.crashes.length - 1, backoff.length - 1)])
  }

  function stop(site: Site): Promise<void> {
    if (site.timer) clearTimeout(site.timer)
    if (site.probe) clearTimeout(site.probe)
    site.timer = site.probe = null
    if (site.stopping) return site.stopping
    const child = site.child
    const group = site.group
    site.stopping = (async () => {
      if (group && (child || groupAlive(group))) {
        signalGroup(group, "SIGTERM")
        if (!(await waitGone(group, graceMs))) {
          signalGroup(group, "SIGKILL")
          await waitGone(group, 60_000)
        }
      }
      if (child && child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("exit", resolve))
      site.child = null
      site.group = null
    })().finally(() => (site.stopping = null))
    return site.stopping
  }

  function restart(site: Site): Promise<void> {
    site.restarting ??= stop(site).then(() => {
      site.restarting = null
      site.crashes = []
      start(site)
    })
    return site.restarting
  }

  async function remove(site: Site) {
    site.removed = true
    sites.delete(site.config.id)
    await stop(site)
    rmSync(join(env.secretsDir, "web", site.config.id), { recursive: true, force: true })
  }

  const statuses = () => Object.fromEntries([...sites.values()].map((site) => [site.config.id, site.status]))

  return {
    ports: () => new Set([...sites.values()].map((site) => site.config.port)),

    async web_sites(params: { sites: GuestSite[] }) {
      const wanted = new Map(params.sites.map((site) => [site.id, site]))
      const work: Promise<void>[] = []
      for (const site of [...sites.values()]) if (!wanted.has(site.config.id)) work.push(remove(site))
      await Promise.all(work)
      const changed: Promise<void>[] = []
      for (const config of wanted.values()) {
        const existing = sites.get(config.id)
        if (existing && existing.key === signature(config)) continue
        if (existing) {
          existing.config = config
          existing.key = signature(config)
          changed.push(restart(existing))
          continue
        }
        const site: Site = {
          config,
          key: signature(config),
          child: null,
          group: null,
          status: { state: "starting", exitCode: null, signal: null },
          crashes: [],
          startedAt: Date.now(),
          timer: null,
          probe: null,
          stopping: null,
          restarting: null,
          removed: false,
          log: { budget: LOG_BYTES_PER_S, refilled: Date.now(), dropped: 0 },
        }
        sites.set(config.id, site)
        start(site)
      }
      await Promise.all(changed)
      return { sites: statuses() }
    },

    async web_restart(params: { id: string; waitMs: number }, signal: AbortSignal) {
      const site = sites.get(params.id)
      if (!site) throw new Error("That app is not running in this sandbox.")
      await restart(site)
      const until = Date.now() + params.waitMs
      while (site.status.state === "starting" && !site.removed && !signal.aborted && Date.now() < until) await sleep(50)
      return site.status
    },

    async web_shutdown() {
      await Promise.all([...sites.values()].map((site) => ((site.removed = true), stop(site))))
      spawnSync("sync")
      return { ok: true as const }
    },
  }
}
