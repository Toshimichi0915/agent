import { spawn, type ChildProcess } from "node:child_process"
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { connect, createServer, type Socket } from "node:net"
import { dirname, join } from "node:path"
import { pipeline } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"

import type { RegistryConfigs } from "../shared/exec.ts"

const START_TIMEOUT_MS = 20_000
const API = "http://podman/v5.0.0/libpod"
const MAX_OUTPUT = 4 * 1024 * 1024

export class PodmanError extends Error {}

export type Podman = ReturnType<typeof createPodman>

export function createPodman({ runtimeDir, idleS }: { runtimeDir: string; idleS: number }) {
  const socketPath = join(runtimeDir, "hortus/podman.sock")
  const registries = process.env.CONTAINERS_REGISTRIES_CONF!
  const uncached = join(dirname(registries), "uncached.conf")
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|LANG|XDG_RUNTIME_DIR|CONTAINERS_.*)$/.test(key)))
  let service: ChildProcess | null = null

  const dial = () =>
    new Promise<Socket>((resolve, reject) => {
      const socket = connect({ path: socketPath, allowHalfOpen: true })
      socket.once("connect", () => resolve(socket)).once("error", reject)
    })

  function start() {
    rmSync(socketPath, { force: true })
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
    const child = spawn("podman", ["system", "service", `--time=${idleS}`, `unix://${socketPath}`], { env, stdio: "ignore" })
    const gone = () => void (service === child && (service = null))
    child.once("error", gone).once("exit", gone)
    service = child
  }

  async function open(signal?: AbortSignal): Promise<Socket> {
    const until = Date.now() + START_TIMEOUT_MS
    for (;;) {
      signal?.throwIfAborted()
      try {
        return await dial()
      } catch (error) {
        if (Date.now() > until) throw error
      }
      if (!service) start()
      await sleep(50)
    }
  }

  return {
    registries(configs: RegistryConfigs) {
      mkdirSync(dirname(registries), { recursive: true, mode: 0o700 })
      writeFileSync(registries, configs.cached)
      writeFileSync(uncached, configs.direct)
      return { ok: true as const }
    },

    listen(path: string): void {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const server = createServer({ allowHalfOpen: true }, (client) => {
        client.on("error", () => client.destroy())
        open().then(
          (upstream) => {
            pipeline(client, upstream, () => {})
            pipeline(upstream, client, () => {})
          },
          () => client.destroy(),
        )
      })
      server.listen(path, () => chmodSync(path, 0o600))
    },

    async api<T>(method: string, path: string, { body, signal }: { body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
      const socket = await open(signal)
      const headers = { "content-type": "application/json" }
      return new Promise<T>((resolve, reject) => {
        const call = request(`${API}${path}`, { method, createConnection: () => socket, headers, signal }, (response) => {
          const parts: Buffer[] = []
          response.on("data", (chunk: Buffer) => parts.push(chunk))
          response.on("error", reject)
          response.on("end", () => {
            const text = Buffer.concat(parts).toString("utf8")
            const answer = (text ? JSON.parse(text) : null) as T
            if (response.statusCode! < 400) resolve(answer)
            else reject(new PodmanError((answer as { message?: string } | null)?.message ?? `Podman answered ${response.statusCode}.`))
          })
        })
        call.on("error", reject)
        call.end(body === undefined ? undefined : JSON.stringify(body))
      })
    },

    run(args: string[], { cached = true, signal, timeoutMs }: { cached?: boolean; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
      return new Promise((resolve, reject) => {
        const child = spawn("podman", args, {
          env: cached ? env : { ...env, CONTAINERS_REGISTRIES_CONF: uncached },
          stdio: ["ignore", "pipe", "pipe"],
          signal,
          timeout: timeoutMs,
          killSignal: "SIGKILL",
        })
        let out = ""
        let err = ""
        child.stdout.setEncoding("utf8").on("data", (text: string) => (out = (out + text).slice(-MAX_OUTPUT)))
        child.stderr.setEncoding("utf8").on("data", (text: string) => (err = (err + text).slice(-4096)))
        child.once("error", reject)
        child.once("close", (code, killed) =>
          code === 0 ? resolve(out) : reject(new PodmanError(err.trim() || `podman ${args[0]} was stopped (${killed ?? code}).`)),
        )
      })
    },

    spawn: (args: string[]) => spawn("podman", args, { env, stdio: ["ignore", "pipe", "pipe"] }),
  }
}
