import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { expect, test, vi } from "vitest"

import { PodmanError, type Podman } from "../src/exec/podman.ts"
import { createServiceHost } from "../src/exec/services.ts"
import type { GuestService } from "../src/shared/exec.ts"

const config: GuestService = {
  id: "svc_1",
  name: "db",
  image: "postgres:17",
  ports: [],
  entrypoint: null,
  command: null,
  env: {},
  mounts: [],
  healthcheck: null,
  memoryMb: 256,
  graceS: 5,
}

async function untilCancelled(signal?: AbortSignal): Promise<never> {
  signal?.throwIfAborted()
  return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true }))
}

function setup() {
  const podman = { containers: new Set<string>(), stuck: "", broken: "" }
  let created = 0
  const fake = {
    api: async (_method: string, path: string, { signal }: { signal?: AbortSignal } = {}) => {
      if (path !== "/containers/create") return { State: { Pid: 0, Running: false } }
      if (podman.stuck === "create") return untilCancelled(signal)
      const Id = `c${++created}`
      podman.containers.add(Id)
      return { Id }
    },
    run: async (args: string[], { signal }: { signal?: AbortSignal } = {}) => {
      if (args.includes(podman.stuck)) return untilCancelled(signal)
      if (args[0] !== "rm") return ""
      if (podman.broken === args.at(-1)) throw new PodmanError("cannot remove container: device or resource busy")
      await new Promise((resolve) => setTimeout(resolve, 10))
      podman.containers.delete(args.at(-1)!)
      return ""
    },
    spawn: () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: 0, signalCode: null }),
  }
  return { podman, handlers: createServiceHost(fake as unknown as Podman, { secretsDir: "/nonexistent", emit: () => {} }).handlers }
}

test("a container that could not be removed is removed before the service gets another one", async () => {
  const { podman, handlers } = setup()
  const { signal } = new AbortController()
  await handlers.service_run(config, signal)
  podman.broken = "c1"
  await expect(handlers.service_run(config, signal)).rejects.toThrow("cannot remove container")
  podman.broken = ""
  await handlers.service_run(config, signal)
  expect([...podman.containers]).toEqual(["c2"])
  await handlers.service_stop({ id: config.id }, signal)
  expect(podman.containers.size).toBe(0)
})

test("a container that can't be removed doesn't cut short the shutdown of the others", async () => {
  vi.spyOn(process, "kill").mockReturnValue(true)
  const { podman, handlers } = setup()
  const { signal } = new AbortController()
  for (const id of ["svc_1", "svc_2"]) await handlers.service_run({ ...config, id }, signal)
  podman.broken = "c1"
  await handlers.service_shutdown({ maxGraceS: 5 })
  expect([...podman.containers]).toEqual(["c1"])
})

test.each([
  ["starting a service", "create", "service_run", config],
  ["stopping a service", "rm", "service_stop", { id: config.id }],
  ["erasing volumes", "unshare", "volumes_delete", { ids: ["vol_1"] }],
] as const)("%s stops at once when it is cancelled, and works the next time", async (_name, stuck, method, params) => {
  const { podman, handlers } = setup()
  const { signal } = new AbortController()
  const call = handlers[method] as (params: unknown, signal: AbortSignal) => Promise<unknown>
  await handlers.service_run(config, signal)
  podman.stuck = stuck
  const cancel = new AbortController()
  const running = call(params, cancel.signal)
  cancel.abort(new Error("cancelled"))
  await expect(running).rejects.toThrow("cancelled")
  podman.stuck = ""
  await call(params, signal)
})
