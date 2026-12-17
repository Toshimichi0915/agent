import { spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs"
import type { Socket } from "node:net"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import type { ContainerStatus, ExecEvent, GuestService } from "../shared/exec.ts"
import { SERVICE_DOMAIN } from "../shared/services.ts"
import type { OpenRequest } from "../shared/ssh-mux.ts"
import { PodmanError, type Podman } from "./podman.ts"
import { safeId } from "./secrets.ts"
import { crashTracker, limitedLog } from "./supervise.ts"
import { dialLoopback } from "./web.ts"

const DISK = "/mnt/services"
const VOLUMES = `${DISK}/volumes`
const NETWORK = "hortus-svc"
const FIRST_PORT = 20_000
const LAST_PORT = 32_000
const PROBE_MS = 300
const SETTLE_MS = 2000
const HEALTHCHECK_S = 5
const SIZES_MS = 60_000
const MAX_PIDS = 256
const UNFINISHED = "unfinished"
const FILL = 'find "$2" -mindepth 1 -delete && cp -a "$1/." "$2"'
const HEALTHCHECK = `sh -c "$1" & pid=$!; (sleep ${HEALTHCHECK_S} && kill -9 "$pid") >/dev/null 2>&1 & killer=$!; wait "$pid"; code=$?; kill "$killer" 2>/dev/null; exit "$code"`

type Image = { Id: string; Digest: string; RepoDigests?: string[] | null }

type Service = {
  config: GuestService
  container: string
  ports: Map<number, number>
  child: ChildProcess | null
  status: ContainerStatus
  crashes: ReturnType<typeof crashTracker>
  startedAt: number
  timer: NodeJS.Timeout | null
  removed: boolean
  log: ReturnType<typeof limitedLog>
}

const LISTENING = "0A"
const LOOPBACK = /^(0100007F|00000000000000000000000001000000|0000000000000000FFFF00000100007F)$/

function openPorts(tables: string[]): Set<number> {
  const ports = new Set<number>()
  for (const line of tables.flatMap((table) => table.split("\n").slice(1))) {
    const [, local = "", , state] = line.trim().split(/\s+/)
    const [address = "", port = ""] = local.split(":")
    if (state === LISTENING && !LOOPBACK.test(address)) ports.add(Number.parseInt(port, 16))
  }
  return ports
}

const listeningPorts = (pid: number) => openPorts(["tcp", "tcp6"].map((name) => readFileSync(`/proc/${pid}/net/${name}`, "utf8")))

export function createServiceHost(podman: Podman, env: { secretsDir: string; emit(event: ExecEvent): void }) {
  const services = new Map<string, Service>()
  const usedPorts = new Set<number>()
  let network: Promise<unknown> | null = null
  let pulls = 0

  const ensureNetwork = () =>
    (network ??= podman.run(["network", "create", NETWORK]).catch((error: Error) => {
      network = null
      throw error
    }))

  function setStatus(service: Service, status: ContainerStatus) {
    service.status = status
    if (!service.removed) env.emit({ event: "service", id: service.config.id, ...status })
  }

  function freePort(): number {
    for (let port = FIRST_PORT; port < LAST_PORT; port++) {
      if (usedPorts.has(port)) continue
      usedPorts.add(port)
      return port
    }
    throw new Error("Too many ports are in use in the service sandbox.")
  }

  const containerSpec = (config: GuestService) => ({
    image: config.image,
    entrypoint: config.entrypoint ?? undefined,
    command: config.command ?? undefined,
    env: config.env,
    image_volume_mode: "ignore",
    cgroup_parent: "/containers",
    resource_limits: { pids: { limit: MAX_PIDS }, memory: { limit: config.memoryMb * 1024 * 1024 } },
    no_new_privileges: true,
    cap_drop: ["NET_RAW"],
    log_configuration: { driver: "none" },
  })

  async function seedVolumes(config: GuestService, signal: AbortSignal) {
    const empty = config.mounts.filter(({ volumeId, readOnly }) => {
      const volume = join(VOLUMES, safeId(volumeId, "volume id"))
      return !readOnly && (existsSync(join(volume, UNFINISHED)) || !existsSync(join(volume, "data")) || isEmpty(join(volume, "data")))
    })
    if (!empty.length) return
    const staging = empty.map((mount) => ({ ...mount, name: `${mount.volumeId}.new` }))
    await podman.run(["unshare", "rm", "-rf", "--", ...staging.map(({ name }) => join(VOLUMES, name))], { signal })
    for (const { name } of staging) {
      await podman.run(["volume", "rm", "--force", name], { signal })
      await podman.run(["volume", "create", name], { signal })
    }
    const body = { ...containerSpec(config), netns: { nsmode: "none" }, volumes: staging.map(({ name, path }) => ({ Name: name, Dest: path })) }
    const { Id } = await podman.api<{ Id: string }>("POST", "/containers/create", { body, signal })
    try {
      await podman.api("POST", `/containers/${Id}/init`, { signal })
    } finally {
      await podman.run(["rm", "--force", "--time=0", Id])
    }
    for (const { name, volumeId } of staging) {
      const volume = join(VOLUMES, volumeId)
      mkdirSync(join(volume, "data"), { recursive: true, mode: 0o755 })
      writeFileSync(join(volume, UNFINISHED), "")
      await podman.run(["unshare", "sh", "-c", FILL, "sh", join(VOLUMES, name, "_data"), join(volume, "data")], { signal })
      spawnSync("sync", ["-f", DISK])
      rmSync(join(volume, UNFINISHED))
      await podman.run(["volume", "rm", "--force", name], { signal })
    }
    spawnSync("sync", ["-f", DISK])
  }

  function isEmpty(dir: string): boolean {
    try {
      return readdirSync(dir).length === 0
    } catch {
      return false
    }
  }

  async function create(config: GuestService, ports: Map<number, number>, signal: AbortSignal): Promise<string> {
    await ensureNetwork()
    await seedVolumes(config, signal)
    for (const { volumeId } of config.mounts) mkdirSync(join(VOLUMES, volumeId, "data"), { recursive: true, mode: 0o755 })
    const body = {
      ...containerSpec(config),
      hostname: config.name,
      netns: { nsmode: "bridge" },
      networks: { [NETWORK]: { aliases: [config.name, `${config.name}.${SERVICE_DOMAIN}`] } },
      portmappings: [...ports].map(([port, hostPort]) => ({ host_ip: "127.0.0.1", host_port: hostPort, container_port: port, protocol: "tcp" })),
      mounts: [...config.mounts]
        .sort((a, b) => a.path.length - b.path.length)
        .map(({ volumeId, path, readOnly }) => ({
          type: "bind",
          source: join(VOLUMES, volumeId, "data"),
          destination: path,
          options: ["rbind", "nodev", "nosuid", readOnly ? "ro" : "rw"],
        })),
    }
    return (await podman.api<{ Id: string }>("POST", "/containers/create", { body, signal })).Id
  }

  async function isReady(service: Service): Promise<boolean> {
    const { State } = await podman.api<{ State: { Pid: number; Running: boolean } }>("GET", `/containers/${service.container}/json`)
    if (!State.Running || !State.Pid) return false
    const { ports, healthcheck } = service.config
    if (ports.length) {
      const open = listeningPorts(State.Pid)
      if (!ports.every((port) => open.has(port))) return false
    } else if (Date.now() - service.startedAt < SETTLE_MS) return false
    if (!healthcheck) return true
    await podman.run(["exec", service.container, "/bin/sh", "-c", HEALTHCHECK, "sh", healthcheck], { timeoutMs: (HEALTHCHECK_S + 3) * 1000 })
    return true
  }

  async function watchStart(service: Service, child: ChildProcess) {
    const waiting = () => !service.removed && service.child === child && service.status.state === "starting"
    while (waiting()) {
      const ready = await isReady(service).catch(() => false)
      if (!waiting()) return
      if (ready) return setStatus(service, { state: "running", exitCode: null })
      await sleep(PROBE_MS)
    }
  }

  function start(service: Service) {
    if (service.removed) return
    const child = podman.spawn(["start", "--attach", service.container])
    service.child = child
    service.startedAt = Date.now()
    setStatus(service, { state: "starting", exitCode: null })
    child.stdout.setEncoding("utf8").on("data", (text: string) => service.log("out", text))
    child.stderr.setEncoding("utf8").on("data", (text: string) => service.log("err", text))
    child.once("error", (error) => service.log("err", `hortus: the service could not start: ${error.message}\n`))
    child.once("close", (exitCode) => {
      if (service.child !== child) return
      service.child = null
      if (service.removed) return
      const delay = service.crashes.retryIn(service.startedAt)
      setStatus(service, { state: delay === null ? "crash_loop" : "starting", exitCode })
      if (delay !== null) service.timer = setTimeout(() => start(service), delay)
    })
    void watchStart(service, child)
  }

  async function remove(id: string, { maxGraceS = Infinity, signal }: { maxGraceS?: number; signal?: AbortSignal } = {}) {
    const service = services.get(id)
    if (!service) return
    service.removed = true
    if (service.timer) clearTimeout(service.timer)
    const child = service.child
    const closed = child && child.exitCode === null && child.signalCode === null ? new Promise((resolve) => child.once("close", resolve)) : null
    await podman.run(["rm", "--force", "--ignore", `--time=${Math.min(service.config.graceS, maxGraceS)}`, service.container], { signal })
    await closed
    services.delete(id)
    for (const port of service.ports.values()) usedPorts.delete(port)
  }

  async function findImage(ref: string): Promise<Image | null> {
    const [image] = JSON.parse(await podman.run(["image", "inspect", "--format=json", "--", ref]).catch(() => "[]")) as Image[]
    return image ?? null
  }

  return {
    async dial(request: OpenRequest): Promise<Socket> {
      const service = services.get(request.service ?? "")
      const port = service?.ports.get(request.port ?? 0)
      if (!port || service?.removed || service?.status.state !== "running") throw new Error("That service isn't running or doesn't use that port.")
      return dialLoopback(port)
    },

    handlers: {
      async service_pull(
        params: { id: string; image: string; digest: string | null; always: boolean; cached: boolean; auth: string | null; timeoutMs: number },
        signal: AbortSignal,
      ) {
        const pinned = params.digest ? `${params.image.replace(/(:[\w][\w.-]*)?(@.*)?$/, "")}@${params.digest}` : params.image
        const ref = params.always ? params.image : pinned
        let found = params.always ? null : await findImage(ref)
        if (!found) {
          const dir = join(env.secretsDir, "registry")
          const authFile = join(dir, `${safeId(params.id, "service id")}-${++pulls}.json`)
          if (params.auth) {
            mkdirSync(dir, { recursive: true, mode: 0o700 })
            writeFileSync(authFile, params.auth, { mode: 0o400 })
          }
          try {
            await podman.run(["pull", "--quiet", ...(params.auth ? ["--authfile", authFile] : []), "--", `docker://${ref}`], {
              signal,
              timeoutMs: params.timeoutMs,
              cached: params.cached,
            })
          } finally {
            rmSync(authFile, { force: true })
          }
          found = await findImage(ref)
          if (!found) throw new PodmanError("The image was downloaded but could not be found afterwards.")
        }
        return { digest: found.Digest, image: found.Id }
      },

      async service_run(config: GuestService, signal: AbortSignal): Promise<ContainerStatus> {
        await remove(config.id, { signal })
        const ports = new Map(config.ports.map((port) => [port, freePort()]))
        const service: Service = {
          config,
          container: "",
          ports,
          child: null,
          status: { state: "starting", exitCode: null },
          crashes: crashTracker(),
          startedAt: Date.now(),
          timer: null,
          removed: false,
          log: limitedLog((stream, text) => env.emit({ event: "log", id: config.id, stream, text })),
        }
        try {
          service.container = await create(config, ports, signal)
        } catch (error) {
          for (const port of ports.values()) usedPorts.delete(port)
          throw error
        }
        services.set(config.id, service)
        start(service)
        return service.status
      },

      async service_stop({ id }: { id: string }, signal: AbortSignal) {
        await remove(id, { signal })
        return { ok: true as const }
      },

      async service_shutdown({ maxGraceS }: { maxGraceS: number }) {
        await Promise.allSettled([...services.keys()].map((id) => remove(id, { maxGraceS })))
        spawnSync("sync")
        setTimeout(() => process.kill(process.pid, "SIGKILL"), 100)
        return { ok: true as const }
      },

      async volumes_delete({ ids }: { ids: string[] }, signal: AbortSignal) {
        const folders = ids.flatMap((id) => [join(VOLUMES, safeId(id, "volume id")), join(VOLUMES, `${id}.new`)])
        await podman.run(["unshare", "rm", "-rf", "--", ...folders], { signal })
        spawnSync("sync", ["-f", DISK])
        return { ok: true as const }
      },

      async images_prune({ keep }: { keep: string[] }, signal: AbortSignal) {
        const free = () => {
          const stats = statfsSync(DISK)
          return stats.bfree * stats.bsize
        }
        const before = free()
        const images = JSON.parse(await podman.run(["images", "--all", "--format=json"], { signal })) as Image[]
        for (const image of images) {
          const digests = [image.Digest, ...(image.RepoDigests ?? []).map((digest) => digest.split("@")[1]!)]
          if (!digests.some((digest) => keep.includes(digest))) await podman.run(["rmi", image.Id], { signal }).catch(() => "")
        }
        await podman.run(["system", "check", "--repair", "--quick"], { signal }).catch(() => "")
        signal.throwIfAborted()
        spawnSync("sync", ["-f", DISK])
        return { bytes: Math.max(0, free() - before) }
      },
    },

    reportSizes() {
      const tick = async () => {
        const ids = readdirSync(VOLUMES).filter((id) => existsSync(join(VOLUMES, id, "data")))
        if (ids.length) {
          const out = await podman.run(["unshare", "du", "-s", "--block-size=1", "--", ...ids.map((id) => join(VOLUMES, id, "data"))]).catch(() => "")
          const sizes = out
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split("\t"))
          env.emit({ event: "volumes", sizes: Object.fromEntries(sizes.map(([bytes, path]) => [path!.split("/").at(-2)!, Number(bytes)])) })
        }
        setTimeout(() => void tick(), SIZES_MS).unref()
      }
      void tick()
    },
  }
}
