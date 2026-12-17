import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { createServer, connect as dial, type AddressInfo, type Socket } from "node:net"
import { join } from "node:path"
import { duplexPair } from "node:stream"

import type { Ctx } from "../src/daemon/context.ts"
import { ApiError } from "../src/daemon/errors.ts"
import { serviceVmOf } from "../src/daemon/services/sandbox.ts"
import type { ServiceInput } from "../src/daemon/services/services.ts"
import { ExecChannel } from "../src/daemon/vm/channel.ts"
import type { Vm, VmSpec } from "../src/daemon/vm/vm.ts"
import { serve } from "../src/exec/server.ts"
import { serveShell } from "../src/exec/shell.ts"
import { serviceSpec } from "../src/shared/api.ts"
import type { ExecEvent, ExecMethods, GuestService } from "../src/shared/exec.ts"
import { portOf } from "./login-helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { until } from "./web-helpers.ts"

type Pull = ExecMethods["service_pull"]["params"]

export type FakeServiceVm = {
  spec: VmSpec
  offline: boolean
  destroyed: boolean
  graceful: boolean
  pulls: Pull[]
  runs: GuestService[]
  stops: string[]
  deletedVolumes: string[]
  pruned: string[][]
  containers: Map<string, GuestService>
  emit(event: ExecEvent): void
  crash(): void
}

export type FakeGuest = {
  boot?: (spec: VmSpec) => Promise<void> | void
  pull?: (params: Pull, signal: AbortSignal) => Promise<void> | void
  run?: (service: GuestService, vm: FakeServiceVm, signal: AbortSignal) => Promise<void> | void
  deleteVolumes?: () => void
  ports?: Record<number, number>
}

export const digestOf = (image: string) => `sha256:${createHash("sha256").update(image).digest("hex")}`

export function serviceContext(ctx: Ctx): Ctx {
  ctx.config.workspaces.min_free_disk_mb = 0
  ctx.config.vm.service_disk_mb = 1
  return ctx
}

export function fakeServiceVms(ctx: Ctx, guest: FakeGuest = {}): FakeServiceVm[] {
  const booted: FakeServiceVm[] = []
  const others = ctx.bootVm
  cleanup(() => {
    for (const state of ctx.runtime.serviceVms.values()) {
      if (state.retry) clearTimeout(state.retry)
      state.updates.clear()
    }
    ctx.runtime.serviceVms.clear()
  })
  ctx.bootVm = async (spec) => {
    if (spec.kind !== "service") return others(spec)
    await guest.boot?.(spec)
    if (spec.signal?.aborted) throw new ApiError(503, "vm_boot_cancelled", "Starting the sandbox was cancelled.")
    const [execHost, execGuest] = duplexPair()
    const [muxHost, muxGuest] = duplexPair()
    let exit = () => {}
    const exited = new Promise<void>((resolve) => (exit = resolve))
    const vm: FakeServiceVm = {
      spec,
      offline: !spec.egress,
      destroyed: false,
      graceful: false,
      pulls: [],
      runs: [],
      stops: [],
      deletedVolumes: [],
      pruned: [],
      containers: new Map(),
      emit: () => {},
      crash: () => {
        execHost.destroy()
        setTimeout(stop, 10)
      },
    }
    const stop = () => {
      if (vm.destroyed) return
      vm.destroyed = true
      shell.stop()
      execHost.destroy()
      muxHost.destroy()
      exit()
    }
    vm.emit = serve(
      { onData: (listener) => void execGuest.on("data", listener), write: (text) => void execGuest.write(text) },
      {
        service_pull: async (params, signal) => {
          vm.pulls.push(params)
          await guest.pull?.(params, signal)
          return { digest: digestOf(params.image), image: params.image }
        },
        service_run: async (service, signal) => {
          vm.runs.push(service)
          await guest.run?.(service, vm, signal)
          vm.containers.set(service.id, service)
          vm.emit({ event: "service", id: service.id, state: "running", exitCode: null })
          return { state: "running", exitCode: null }
        },
        service_stop: async ({ id }) => {
          vm.stops.push(id)
          vm.containers.delete(id)
          return { ok: true }
        },
        service_shutdown: async () => {
          vm.graceful = true
          setTimeout(stop, 5)
          return { ok: true }
        },
        volumes_delete: async ({ ids }) => {
          guest.deleteVolumes?.()
          vm.deletedVolumes.push(...ids)
          return { ok: true }
        },
        images_prune: async ({ keep }) => {
          vm.pruned.push(keep)
          return { bytes: 1024 }
        },
      },
      "service",
    ).emit
    const agentDir = join(ctx.paths.home, `service-agent-${booted.length}`)
    mkdirSync(agentDir, { recursive: true })
    const shell = serveShell(portOf(muxGuest), {
      cwd: agentDir,
      sftpServer: "",
      agentDir,
      env: {},
      dial: async (request) => {
        const port = guest.ports?.[request.port!]
        if (!vm.containers.has(request.service!) || !port) throw new Error("connection refused")
        const socket = dial(port, "127.0.0.1")
        await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject))
        return socket
      },
    })
    booted.push(vm)
    cleanup(stop)
    const channel = new ExecChannel(execHost)
    await channel.ready
    return { id: `svc_${booted.length}`, kind: "service", services: muxHost, exec: channel, exited, destroy: stop, console: "" } as unknown as Vm
  }
  return booted
}

export const serviceInput = (overrides: Partial<ServiceInput> = {}): ServiceInput => ({
  ...serviceSpec.parse({ name: "db", image: "postgres:17", ports: [5432] }),
  ...overrides,
})

export const newVolume = (name: string, mountPath = "/data", readOnly = false) => ({ volumeId: null, newName: name, mountPath, readOnly })

export const serviceUp = (ctx: Ctx, workspaceId: string, serviceId: string) =>
  until(() => {
    const state = serviceVmOf(ctx, workspaceId)
    return state?.processes.get(serviceId)?.state === "running" && !state.updates.has(serviceId)
  }, "the service to run")

export async function listen(onConnection: (socket: Socket) => void): Promise<number> {
  const server = createServer((socket) => onConnection(socket.on("error", () => {})))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => void server.close())
  return (server.address() as AddressInfo).port
}

export const echoServer = () => listen((socket) => void socket.pipe(socket))
