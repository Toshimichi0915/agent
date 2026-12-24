import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test, vi } from "vitest"

import { createCredential, setResourceEnabled, updateCredential, type CredentialInput } from "../src/daemon/core/resources.ts"
import { setUserDisabled } from "../src/daemon/core/users.ts"
import { deleteWorkspace } from "../src/daemon/core/workspaces.ts"
import type { ServiceRow, VolumeRow } from "../src/daemon/db/rows.ts"
import { ApiError } from "../src/daemon/errors.ts"
import { diskFormatted, hasDisk, prepareDisk } from "../src/daemon/services/disk.ts"
import { autoBootServices, relaunch, serviceProcess, serviceVmOf, shutdownServices } from "../src/daemon/services/sandbox.ts"
import * as services from "../src/daemon/services/services.ts"
import { DISK_DAMAGED } from "../src/daemon/vm/vm.ts"
import { serviceErrorText } from "../src/shared/wording.ts"
import { client } from "./client.ts"
import { envCredential, notificationsOf, world } from "./helpers.ts"
import { fakePlatform } from "./platform.ts"
import { digestOf, fakeServiceVms, newVolume, serviceContext, serviceInput, serviceUp, type FakeGuest } from "./service-helpers.ts"
import { until } from "./web-helpers.ts"

afterEach(() => vi.restoreAllMocks())

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const KEY: CredentialInput = {
  name: "key",
  description: "",
  confidentiality: "PUBLIC",
  acl: [],
  targetDomains: [],
  env: [{ key: "KEY", value: "the-secret-value", secret: true }],
}

function setup(guest: FakeGuest = {}) {
  const w = world()
  serviceContext(w.ctx)
  const vms = fakeServiceVms(w.ctx, guest)
  const row = (id: string) => services.getService(w.ctx, id) as ServiceRow
  const volumes = (workspaceId: string) => w.ctx.db.all<VolumeRow>("SELECT * FROM workspace_volumes WHERE workspace_id = ? ORDER BY name", workspaceId)
  const add = async (overrides = {}, workspaceId = w.teamWs) => {
    const id = await services.createService(w.ctx, w.alice, workspaceId, { ...serviceInput(overrides), enabled: true })
    await serviceUp(w.ctx, workspaceId, id)
    return id
  }
  const edit = (id: string, overrides = {}) => services.updateService(w.ctx, w.alice, w.teamWs, id, { ...serviceInput(overrides), enabled: true })
  const off = (id: string) => services.setServiceEnabled(w.ctx, w.alice, w.teamWs, id, false)
  const stopped = () => until(() => !serviceVmOf(w.ctx, w.teamWs)?.handle, "the sandbox to stop")
  const told = () => notificationsOf(w.ctx, w.alice.id).map((notification) => notification.event_type)
  return { ...w, vms, told, row, volumes, add, edit, off, stopped }
}

test("a Workspace Admin adds a service and it runs with its settings, credentials and volume", async () => {
  const { ctx, alice, team, teamWs, vms, row, volumes, add } = setup()
  const secret = envCredential(ctx, alice, `group:${team}`, "db-password", ["POSTGRES_PASSWORD"])
  setResourceEnabled(ctx, alice, teamWs, "credential", secret, true)
  const id = await add({
    command: "postgres -c 'max_connections=20'",
    env: [{ key: "POSTGRES_DB", value: "app" }],
    credentialIds: [secret],
    mounts: [newVolume("pg", "/var/lib/postgresql/data")],
    memoryMb: 512,
  })
  expect(vms).toHaveLength(1)
  expect(vms[0]!.spec).toMatchObject({ kind: "service", disk: { format: true } })
  const [volume] = volumes(teamWs)
  expect(volume).toMatchObject({ name: "pg", last_service_name: "db", status: "active" })
  expect(vms[0]!.runs).toEqual([
    {
      id,
      name: "db",
      image: "docker.io/library/postgres:17",
      ports: [5432],
      entrypoint: null,
      command: ["postgres", "-c", "max_connections=20"],
      env: { POSTGRES_DB: "app", POSTGRES_PASSWORD: "db-password-POSTGRES_PASSWORD-secret-value" },
      mounts: [{ volumeId: volume!.id, path: "/var/lib/postgresql/data", readOnly: false }],
      healthcheck: null,
      memoryMb: 512,
      graceS: 10,
    },
  ])
  expect(row(id).resolved_digest).toBe(digestOf("docker.io/library/postgres:17"))
})

test("members can see and restart services but only Workspace Admins can change them", async () => {
  const { ctx, bob, carol, teamWs, vms, add } = setup()
  const id = await add()
  await expect(services.createService(ctx, bob, teamWs, { ...serviceInput({ name: "two" }), enabled: true })).rejects.toThrow("Only a Workspace Admin")
  await expect(services.updateServiceImage(ctx, bob, teamWs, id)).rejects.toThrow("Only a Workspace Admin")
  await expect(services.pruneImages(ctx, bob, teamWs)).rejects.toThrow("Only a Workspace Admin")
  await expect(services.restartService(ctx, carol, teamWs, id)).rejects.toThrow("not found")
  await services.restartService(ctx, bob, teamWs, id)
  await until(() => vms[0]!.runs.length === 2, "the restart")
})

test("a service of another workspace can't be reached through a workspace one administers", async () => {
  const { ctx, root, alice, bob, teamWs, aliceWs, add } = setup()
  const id = await add()
  await expect(services.restartService(ctx, alice, aliceWs, id)).rejects.toThrow("Service was not found.")
  await expect(services.deleteService(ctx, root, aliceWs, id)).rejects.toThrow()
  expect(() => services.serviceLogs(ctx, bob, aliceWs, id, 0)).toThrow()
  expect(services.getService(ctx, id)?.workspace_id).toBe(teamWs)
})

test("settings that can't work are refused with the field that is wrong", async () => {
  const { ctx, alice, teamWs, add } = setup()
  await add()
  const create = (overrides: object) => services.createService(ctx, alice, teamWs, { ...serviceInput({ name: "two" }), ...overrides, enabled: false })
  await expect(create({ name: "db" })).rejects.toThrow("Name: This workspace already has a service named db")
  await expect(create({ image: "https://x" })).rejects.toThrow("Container image: Enter just the image")
  await expect(create({ image: "evil.service.hortus/x" })).rejects.toThrow("Container image: Images can't come from evil.service.hortus")
  await expect(create({ ports: [0] })).rejects.toThrow("Ports: ")
  await expect(create({ mounts: [newVolume("x", "/proc/x")] })).rejects.toThrow("Volumes: Volume 1: /proc is used by the system")
  await expect(create({ credentialIds: ["cred_missing"] })).rejects.toThrow("Credentials: ")
  await expect(create({ memoryMb: 1_000_000 })).rejects.toThrow("Memory limit: ")
  ctx.config.services.max_services_per_workspace = 1
  await expect(create({})).rejects.toThrow("at most 1 services")
})

test("a new image is downloaded while the old container keeps running, then swapped in", async () => {
  let release = () => {}
  const { ctx, teamWs, vms, row, add, edit } = setup({
    pull: ({ image }) => (image.endsWith(":18") ? new Promise<void>((resolve) => (release = resolve)) : undefined),
  })
  const id = await add()
  await edit(id, { image: "postgres:18" })
  await until(() => vms[0]!.pulls.length === 2, "the download")
  expect(row(id).resolved_digest).toBeNull()
  expect(vms[0]!.containers.get(id)?.image).toBe("docker.io/library/postgres:17")
  expect(serviceProcess(ctx, row(id))?.state).toBe("updating")
  release()
  await until(() => vms[0]!.containers.get(id)?.image === "docker.io/library/postgres:18", "the new version")
  await serviceUp(ctx, teamWs, id)
  expect(row(id).resolved_digest).toBe(digestOf("docker.io/library/postgres:18"))
  expect(vms[0]!.stops).toEqual([])
})

test("a failed download leaves the old container running and tells Workspace Admins, with the reason in the logs", async () => {
  const { ctx, alice, teamWs, vms, row, add, edit, told } = setup({
    pull: ({ image }) => {
      if (image.endsWith(":nope")) throw new Error("manifest unknown")
    },
  })
  const id = await add()
  await edit(id, { image: "postgres:nope" })
  await until(() => row(id).last_error === "image_pull_failed", "the failure")
  expect(vms[0]!.containers.get(id)?.image).toBe("docker.io/library/postgres:17")
  expect(serviceProcess(ctx, row(id))?.state).toBe("running")
  expect(services.serviceLogs(ctx, alice, teamWs, id, 0).lines.map((line) => line.text)).toEqual([
    "hortus: postgres:nope could not be downloaded: manifest unknown",
  ])
  expect(told()).toContain("service_update_failed")
  await edit(id, { image: "postgres:18" })
  await until(() => row(id).last_error === null && vms[0]!.containers.get(id)?.image.endsWith(":18") === true, "the next version")
})

test("an edit during a download drops the download it replaces", async () => {
  const waiting: string[] = []
  const { ctx, teamWs, vms, row, add, edit } = setup({
    pull: ({ image }, signal) => {
      if (!image.endsWith(":slow")) return
      waiting.push(image)
      return new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled"))))
    },
  })
  const id = await add()
  await edit(id, { image: "postgres:slow" })
  await until(() => waiting.length === 1, "the slow download")
  await edit(id, { image: "postgres:18" })
  await serviceUp(ctx, teamWs, id)
  await until(() => vms[0]!.containers.get(id)?.image.endsWith(":18") === true, "the later image")
  expect(row(id)).toMatchObject({ last_error: null, resolved_digest: digestOf("docker.io/library/postgres:18") })
})

test("a failed download is reported also when the service was saved unchanged while it ran", async () => {
  let fail: (error: Error) => void = () => {}
  const { ctx, alice, teamWs, vms, row, edit, told } = setup({ pull: () => new Promise<void>((_, reject) => (fail = reject)) })
  const id = await services.createService(ctx, alice, teamWs, { ...serviceInput(), enabled: true })
  await until(() => vms[0]?.pulls.length === 1, "the download")
  await edit(id)
  await pause(100)
  expect(vms[0]!.pulls).toHaveLength(1)
  fail(new Error("manifest unknown"))
  await until(() => !serviceVmOf(ctx, teamWs)?.updates.size, "the download to end")
  await pause(300)
  expect(row(id).last_error).toBe("image_pull_failed")
  expect(told()).toEqual(["service_update_failed"])
})

test("a download that failed is tried again when the service is saved again, turned off and on, or turned on while it is on", async () => {
  let down = true
  const { ctx, alice, teamWs, vms, row, add, edit } = setup({
    pull: ({ image }) => {
      if (down && !image.endsWith(":17")) throw new Error("registry unavailable")
    },
  })
  const id = await add()
  await edit(id, { image: "postgres:18" })
  const cache = await services.createService(ctx, alice, teamWs, { ...serviceInput({ name: "cache", image: "redis:8" }), enabled: true })
  for (const failed of [id, cache]) await until(() => row(failed).last_error === "image_pull_failed", "the failed download")
  down = false
  await edit(id, { image: "postgres:18" })
  await until(() => vms[0]!.containers.get(id)?.image === "docker.io/library/postgres:18", "the new image")
  await services.setServiceEnabled(ctx, alice, teamWs, cache, false)
  await services.setServiceEnabled(ctx, alice, teamWs, cache, true)
  await serviceUp(ctx, teamWs, cache)
  down = true
  await edit(id, { image: "postgres:19" })
  await until(() => row(id).last_error === "image_pull_failed", "the failed download")
  down = false
  await services.setServiceEnabled(ctx, alice, teamWs, id, true)
  await until(() => vms[0]!.containers.get(id)?.image === "docker.io/library/postgres:19", "the image after turning it on again")
})

test("taking a volume or a credential away stops the old container before the new one is prepared", async () => {
  let order: string[] = []
  const { ctx, alice, team, teamWs, vms, add, edit } = setup({ pull: () => void order.push("pull") })
  const secret = envCredential(ctx, alice, `group:${team}`, "key", ["KEY"])
  setResourceEnabled(ctx, alice, teamWs, "credential", secret, true)
  const id = await add({ mounts: [newVolume("data")], credentialIds: [secret] })
  const volumeId = services.volumeNamed(ctx, teamWs, "data")!.id
  order = []
  const stop = vms[0]!.stops.push.bind(vms[0]!.stops)
  vms[0]!.stops.push = (...ids) => (order.push("stop"), stop(...ids))
  await edit(id, { credentialIds: [secret] })
  await until(() => vms[0]!.runs.length === 2, "the new container")
  expect(order).toEqual(["stop", "pull"])
  order = []
  await edit(id, { mounts: [{ ...newVolume("", "/data"), volumeId }] })
  await until(() => vms[0]!.runs.length === 3, "the new container")
  expect(order).toEqual(["stop", "pull"])
  expect(vms[0]!.runs[2]).toMatchObject({ mounts: [{ volumeId, path: "/data", readOnly: false }], env: {} })
})

test("a volume moved from one service to another is released by the first before the second starts", async () => {
  const { ctx, alice, teamWs, vms, add } = setup({
    run: (service, vm) => {
      for (const other of vm.containers.values())
        if (other.id !== service.id && other.mounts.some((mount) => service.mounts.some((m) => m.volumeId === mount.volumeId))) throw new Error("volume in use")
    },
  })
  const one = await add({ mounts: [newVolume("data")] })
  const two = await add({ name: "two" })
  const mount = { ...newVolume("", "/data"), volumeId: services.volumeNamed(ctx, teamWs, "data")!.id }
  await expect(services.updateService(ctx, alice, teamWs, two, { ...serviceInput({ name: "two", mounts: [mount] }), enabled: true })).rejects.toThrow(
    "db already writes to data",
  )
  await services.updateService(ctx, alice, teamWs, one, { ...serviceInput(), enabled: true })
  await services.updateService(ctx, alice, teamWs, two, { ...serviceInput({ name: "two", mounts: [mount] }), enabled: true })
  await services.restartService(ctx, alice, teamWs, two)
  await until(() => vms[0]!.containers.get(two)?.mounts.length === 1, "the second service to take the volume")
  await serviceUp(ctx, teamWs, two)
})

test("a volume never has two containers writing to it, also while the first one still runs with its old settings", async () => {
  const clashes: string[] = []
  const { ctx, teamWs, vms, row, volumes, add, edit } = setup({
    pull: ({ image }) => {
      if (image.endsWith(":nope")) throw new Error("manifest unknown")
    },
    run: (service, vm) => {
      const writes = service.mounts.filter((mount) => !mount.readOnly).map((mount) => mount.volumeId)
      for (const other of vm.containers.values())
        if (other.id !== service.id && other.mounts.some((mount) => !mount.readOnly && writes.includes(mount.volumeId)))
          clashes.push(`${service.name} writes to a volume that ${other.name} still writes to`)
    },
  })
  const one = await add({ name: "one", mounts: [newVolume("data")] })
  const volumeId = volumes(teamWs)[0]!.id
  const two = await add({ name: "two" })
  await edit(one, { name: "one", image: "postgres:nope", mounts: [{ ...newVolume("", "/data", true), volumeId }] })
  await until(() => row(one).last_error === "image_pull_failed", "the failed download")
  await edit(two, { name: "two", mounts: [{ ...newVolume("", "/data"), volumeId }] })
  await until(() => vms[0]!.containers.get(two)?.mounts.length === 1, "the second writer")
  await serviceUp(ctx, teamWs, two)
  expect(clashes).toEqual([])
})

test("two services can share a volume only when at most one of them writes to it", async () => {
  const { ctx, teamWs, add } = setup()
  await add({ mounts: [newVolume("data")] })
  const volumeId = services.volumeNamed(ctx, teamWs, "data")!.id
  await expect(add({ name: "two", mounts: [{ ...newVolume("", "/d"), volumeId }] })).rejects.toThrow("db already writes to data")
  await add({ name: "two", mounts: [{ ...newVolume("", "/d", true), volumeId }] })
})

test("settings that only concern the registry sign-in don't restart a running container", async () => {
  const { ctx, alice, team, teamWs, vms, add, edit } = setup()
  const id = await add()
  const registry = envCredential(ctx, alice, `group:${team}`, "registry", ["REGISTRY_USERNAME", "REGISTRY_PASSWORD"])
  setResourceEnabled(ctx, alice, teamWs, "credential", registry, true)
  await edit(id, { registryCredentialId: registry })
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(vms[0]!.runs).toHaveLength(1)
  await services.updateServiceImage(ctx, alice, teamWs, id)
  await until(() => vms[0]!.runs.length === 2, "the update")
  const pull = vms[0]!.pulls.at(-1)!
  expect(pull).toMatchObject({ always: true, cached: false })
  const auth = Buffer.from("registry-REGISTRY_USERNAME-secret-value:registry-REGISTRY_PASSWORD-secret-value").toString("base64")
  expect(JSON.parse(pull.auth!)).toEqual({ auths: { "docker.io": { auth } } })
})

test("turning off the last service stops the sandbox cleanly and keeps the volumes", async () => {
  const { ctx, teamWs, vms, volumes, add, off, stopped } = setup()
  const id = await add({ mounts: [newVolume("data")] })
  await off(id)
  await stopped()
  expect(vms[0]).toMatchObject({ destroyed: true, graceful: true })
  expect(volumes(teamWs)).toHaveLength(1)
  expect(hasDisk(ctx, teamWs)).toBe(true)
})

test("deleting a service keeps its volume, which remembers who used it, and a new service can take it", async () => {
  const { ctx, alice, teamWs, volumes, add, stopped } = setup()
  const id = await add({ mounts: [newVolume("data")] })
  await services.deleteService(ctx, alice, teamWs, id)
  await stopped()
  expect(volumes(teamWs)).toMatchObject([{ name: "data", last_service_name: "db" }])
  await add({ name: "db-two", mounts: [{ ...newVolume("", "/data"), volumeId: volumes(teamWs)[0]!.id }] })
  expect(volumes(teamWs)).toMatchObject([{ name: "data", last_service_name: "db-two" }])
})

test("deleting a volume in a running sandbox removes its data there, and one in use can't be deleted", async () => {
  const { ctx, alice, teamWs, vms, volumes, add, edit } = setup()
  const id = await add({ mounts: [newVolume("data")] })
  const volume = volumes(teamWs)[0]!
  await expect(services.deleteVolume(ctx, alice, teamWs, volume.id)).rejects.toThrow("data is used by db. Remove it there first.")
  await edit(id)
  await services.deleteVolume(ctx, alice, teamWs, volume.id)
  expect(vms[0]!.stops).toEqual([id])
  expect(vms[0]!.deletedVolumes).toEqual([volume.id])
  expect(volumes(teamWs)).toEqual([])
})

test("deleting a volume while services are stopped uses a sandbox without network, and the last one frees the whole disk", async () => {
  const { ctx, alice, teamWs, vms, volumes, row, add, stopped } = setup()
  const id = await add({ mounts: [newVolume("one", "/one"), newVolume("two", "/two")] })
  await services.deleteService(ctx, alice, teamWs, id)
  await stopped()
  const [one, two] = volumes(teamWs)
  await services.deleteVolume(ctx, alice, teamWs, one!.id)
  expect(vms).toHaveLength(2)
  expect(vms[1]).toMatchObject({ offline: true, destroyed: true, deletedVolumes: [one!.id] })
  expect(serviceVmOf(ctx, teamWs)).toMatchObject({ status: "stopped", handle: null })
  const other = await services.createService(ctx, alice, teamWs, { ...serviceInput(), enabled: false })
  ctx.db.run("UPDATE workspace_services SET resolved_digest = ? WHERE id = ?", digestOf("x"), other)
  await services.deleteVolume(ctx, alice, teamWs, two!.id)
  expect(vms).toHaveLength(2)
  expect(hasDisk(ctx, teamWs)).toBe(false)
  expect(volumes(teamWs)).toEqual([])
  expect(row(other).resolved_digest).toBeNull()
})

test("a volume whose data couldn't be deleted yet is gone from view and its data goes when the services start again", async () => {
  let broken = true
  const { ctx, alice, teamWs, vms, add, stopped } = setup({
    boot: (spec) => {
      if (!spec.egress && broken) throw new Error("no room")
    },
  })
  const id = await add({ mounts: [newVolume("one", "/one"), newVolume("two", "/two")] })
  await services.deleteService(ctx, alice, teamWs, id)
  await stopped()
  const one = services.volumeNamed(ctx, teamWs, "one")!.id
  await services.deleteVolume(ctx, alice, teamWs, one)
  expect(services.volumeViews(ctx, [teamWs]).map((volume) => volume.name)).toEqual(["two"])
  broken = false
  await add({ name: "next", mounts: [newVolume("one", "/one")] })
  expect(vms.at(-1)!.deletedVolumes).toEqual([one])
})

test("a volume whose data can't be erased doesn't keep the services from starting", async () => {
  const { ctx, alice, teamWs, volumes, add, edit, vms } = setup({
    deleteVolumes: () => {
      throw new Error("rm: cannot remove 'data': Input/output error")
    },
  })
  const id = await add({ mounts: [newVolume("old"), newVolume("older", "/older"), newVolume("kept", "/kept")] })
  const ids = new Map(volumes(teamWs).map((volume) => [volume.name, volume.id]))
  await edit(id, { mounts: [{ ...newVolume("", "/kept"), volumeId: ids.get("kept")! }] })
  await serviceUp(ctx, teamWs, id)
  await services.deleteVolume(ctx, alice, teamWs, ids.get("old")!)
  await services.stopServiceSandbox(ctx, alice, teamWs)
  await services.deleteVolume(ctx, alice, teamWs, ids.get("older")!)
  expect(services.volumeViews(ctx, [teamWs]).map((volume) => volume.name)).toEqual(["kept"])
  await services.startServiceSandbox(ctx, alice, teamWs)
  await serviceUp(ctx, teamWs, id)
  expect(vms.at(-1)!.offline).toBe(false)
  expect(serviceVmOf(ctx, teamWs)).toMatchObject({ status: "running", error: null })
})

test("unused images can be removed while running, while stopped, and not during a download", async () => {
  let release = () => {}
  const { ctx, alice, teamWs, vms, add, edit, off, stopped } = setup({
    pull: ({ image }) => (image.endsWith(":18") ? new Promise<void>((resolve) => (release = resolve)) : undefined),
  })
  const id = await add({ mounts: [newVolume("data")] })
  expect(await services.pruneImages(ctx, alice, teamWs)).toBe(1024)
  expect(vms[0]!.pruned).toEqual([[digestOf("docker.io/library/postgres:17")]])
  const mounts = [{ ...newVolume("", "/data"), volumeId: services.volumeNamed(ctx, teamWs, "data")!.id }]
  await edit(id, { image: "postgres:18", mounts })
  await expect(services.pruneImages(ctx, alice, teamWs)).rejects.toThrow("An image is being downloaded")
  await until(() => vms[0]!.pulls.length === 2, "the download")
  release()
  await serviceUp(ctx, teamWs, id)
  await off(id)
  await stopped()
  expect(await services.pruneImages(ctx, alice, teamWs)).toBe(1024)
  expect(vms.at(-1)).toMatchObject({ offline: true, pruned: [[digestOf("docker.io/library/postgres:18")]] })
})

test("a service sandbox that can't start because of the sandbox image says how to fix it", async () => {
  let problem: string | null = null
  const { ctx, alice, teamWs, add, off, stopped } = setup({
    boot: () => {
      if (problem) throw new ApiError(503, problem, "The VM image can't be used.")
    },
  })
  const id = await add()
  for (const code of ["image_outdated", "image_missing"]) {
    problem = null
    await off(id)
    await stopped()
    problem = code
    await services.setServiceEnabled(ctx, alice, teamWs, id, true)
    await until(() => serviceVmOf(ctx, teamWs)?.error === code, `${code} to be noticed`)
    expect(serviceErrorText(code)).toContain("hortus image build")
  }
})

test("the services disk can be reset only when nothing is left on it, unless it is damaged", async () => {
  let damaged = false
  const { ctx, alice, teamWs, row, volumes, add, off, stopped, told } = setup({
    boot: () => {
      if (damaged) throw new ApiError(503, DISK_DAMAGED, "damaged")
    },
  })
  const id = await add({ mounts: [newVolume("data")] })
  await expect(services.resetServicesDisk(ctx, alice, teamWs, true)).rejects.toThrow("Stop the service sandbox first.")
  await off(id)
  await stopped()
  await expect(services.resetServicesDisk(ctx, alice, teamWs, true)).rejects.toThrow("turn off every service and delete every volume")
  damaged = true
  await services.setServiceEnabled(ctx, alice, teamWs, id, true)
  await until(() => serviceVmOf(ctx, teamWs)?.error === "service_disk_fsck_failed", "the damaged disk to be noticed")
  expect(told()).toContain("service_vm_stopped")
  await expect(services.resetServicesDisk(ctx, alice, teamWs, false)).rejects.toThrow("add --force on the command line")
  await services.resetServicesDisk(ctx, alice, teamWs, true)
  expect(row(id)).toMatchObject({ enabled: 0, resolved_digest: null, last_error: "disk_reset" })
  expect(volumes(teamWs)).toEqual([])
  expect(hasDisk(ctx, teamWs)).toBe(false)
  expect(serviceVmOf(ctx, teamWs)?.error).toBeNull()
  damaged = false
  await services.setServiceEnabled(ctx, alice, teamWs, id, true)
  await serviceUp(ctx, teamWs, id)
})

test("a credential that is turned off turns off the services that use it and starts the others in a fresh sandbox", async () => {
  const { ctx, alice, team, teamWs, vms, row, add, told } = setup()
  const secret = envCredential(ctx, alice, `group:${team}`, "key", ["KEY"])
  const registry = envCredential(ctx, alice, `group:${team}`, "registry", ["REGISTRY_USERNAME", "REGISTRY_PASSWORD"])
  for (const id of [secret, registry]) setResourceEnabled(ctx, alice, teamWs, "credential", id, true)
  const plain = await add({ name: "plain" })
  const uses = await add({ credentialIds: [secret] })
  const signsIn = await add({ name: "private", registryCredentialId: registry })
  setResourceEnabled(ctx, alice, teamWs, "credential", secret, false)
  setResourceEnabled(ctx, alice, teamWs, "credential", registry, false)
  for (const id of [uses, signsIn]) expect(row(id)).toMatchObject({ enabled: 0, last_error: "credential_revoked" })
  await until(() => vms.length > 1 && vms.at(-1)!.containers.has(plain), "the remaining service")
  expect(vms[0]).toMatchObject({ destroyed: true, graceful: false })
  expect([...vms.at(-1)!.containers.keys()]).toEqual([plain])
  expect(told()).toContain("credential_revoked")
  expect(ctx.db.get<{ config_invalid: number }>("SELECT config_invalid FROM workspaces WHERE id = ?", teamWs)?.config_invalid).toBe(0)
})

test("a credential in use can't be edited so that the service would stop working, and a new value restarts the service", async () => {
  const { ctx, alice, team, teamWs, vms, add } = setup()
  const secret = envCredential(ctx, alice, `group:${team}`, "key", ["KEY"])
  const registry = envCredential(ctx, alice, `group:${team}`, "registry", ["REGISTRY_USERNAME", "REGISTRY_PASSWORD"])
  for (const id of [secret, registry]) setResourceEnabled(ctx, alice, teamWs, "credential", id, true)
  const id = await add({ env: [{ key: "PLAIN", value: "1" }], credentialIds: [secret], registryCredentialId: registry })
  const save = (credential: string, name: string, keys: string[]) =>
    updateCredential(ctx, alice, credential, {
      name,
      description: "",
      confidentiality: "PRIVATE",
      acl: [{ kind: "group", id: team }],
      targetDomains: [],
      env: keys.map((key) => ({ key, value: `fresh-${key}-value`, secret: true })),
    })
  expect(() => save(secret, "key", ["PLAIN"])).toThrow("The service db uses this credential and already sets PLAIN itself.")
  expect(() => save(registry, "registry", ["REGISTRY_USERNAME"])).toThrow("The service db signs in to its image registry with this credential.")
  expect(() => save(registry, "registry", ["DOCKER_AUTH_CONFIG"])).toThrow("DOCKER_AUTH_CONFIG must be JSON")
  save(secret, "key", ["KEY"])
  await until(() => vms[0]!.containers.get(id)?.env.KEY === "fresh-KEY-value", "the new value")
  await serviceUp(ctx, teamWs, id)
  save(secret, "renamed", ["KEY"])
  await pause(200)
  expect(vms[0]!.runs).toHaveLength(2)
})

test("a credential turned off while the sandbox is stopped by hand doesn't start the other services again", async () => {
  let release = () => {}
  const { ctx, alice, team, teamWs, vms, add } = setup({
    boot: (spec) => (spec.egress ? undefined : new Promise<void>((resolve) => (release = resolve))),
  })
  const [first, second] = ["first", "second"].map((name) => envCredential(ctx, alice, `group:${team}`, name, [name.toUpperCase()])) as [string, string]
  for (const id of [first, second]) setResourceEnabled(ctx, alice, teamWs, "credential", id, true)
  await add({ mounts: [newVolume("keep", "/keep")] })
  await add({ name: "one", credentialIds: [first] })
  await add({ name: "two", credentialIds: [second] })

  const stopping = services.stopServiceSandbox(ctx, alice, teamWs)
  await until(() => serviceVmOf(ctx, teamWs)!.status === "stopped", "the stop to begin")
  setResourceEnabled(ctx, alice, teamWs, "credential", first, false)
  await stopping

  const pruning = services.pruneImages(ctx, alice, teamWs)
  await until(() => serviceVmOf(ctx, teamWs)!.status === "maintenance", "the images to be removed")
  setResourceEnabled(ctx, alice, teamWs, "credential", second, false)
  release()
  await pruning
  await pause(200)
  expect(vms.filter((vm) => !vm.offline)).toHaveLength(1)
  expect(serviceVmOf(ctx, teamWs)).toMatchObject({ status: "stopped", error: "stopped_manually" })
})

test("secrets a service prints are hidden in its logs", async () => {
  const { ctx, alice, team, teamWs, vms, add } = setup()
  const secret = envCredential(ctx, alice, `group:${team}`, "key", ["KEY"])
  setResourceEnabled(ctx, alice, teamWs, "credential", secret, true)
  const id = await add({ credentialIds: [secret] })
  vms[0]!.emit({ event: "log", id, stream: "out", text: "using key-KEY-secret-value now\n" })
  await until(() => services.serviceLogs(ctx, alice, teamWs, id, 0).lines.length > 0, "the output")
  expect(services.serviceLogs(ctx, alice, teamWs, id, 0).lines[0]!.text).toBe("using [REDACTED:key] now")
  expect(services.serviceLogsArePrivate(ctx, services.getService(ctx, id)!)).toBe(true)
})

test.each(["the sandbox was stopped", "the service was turned off"])(
  "logs stay private when the credential became private and was taken away while %s",
  async (off) => {
    const { ctx, root, alice, team, teamWs, vms, row, add } = setup()
    const secret = createCredential(ctx, root, { ...KEY, scope: `group:${team}`, kind: "env" })
    setResourceEnabled(ctx, alice, teamWs, "credential", secret, true)
    const id = await add({ credentialIds: [secret] })
    vms[0]!.emit({ event: "log", id, stream: "out", text: "a row of data\n" })
    await until(() => services.serviceLogs(ctx, alice, teamWs, id, 0).lines.length > 0, "the output")
    expect(services.serviceLogsArePrivate(ctx, row(id))).toBe(false)
    const enabled = off === "the sandbox was stopped"
    if (enabled) await services.stopServiceSandbox(ctx, alice, teamWs)
    else await services.setServiceEnabled(ctx, alice, teamWs, id, false)
    updateCredential(ctx, root, secret, { ...KEY, confidentiality: "PRIVATE" })
    await pause(100)
    expect(services.serviceLogsArePrivate(ctx, row(id))).toBe(true)
    await services.updateService(ctx, alice, teamWs, id, { ...serviceInput(), enabled })
    expect(services.serviceLogsArePrivate(ctx, row(id))).toBe(true)
  },
)

test("logs written with a credential that became private stay private after the credential is taken away", async () => {
  const { ctx, root, alice, team, teamWs, vms, row, add, edit } = setup()
  const credential = createCredential(ctx, root, { ...KEY, scope: `group:${team}`, kind: "env" })
  setResourceEnabled(ctx, alice, teamWs, "credential", credential, true)
  const id = await add({ credentialIds: [credential] })
  vms[0]!.emit({ event: "log", id, stream: "out", text: "customer list\n" })
  await until(() => services.serviceLogs(ctx, alice, teamWs, id, 0).lines.length > 0, "the output")
  expect(services.serviceLogsArePrivate(ctx, row(id))).toBe(false)
  updateCredential(ctx, root, credential, { ...KEY, confidentiality: "PRIVATE" })
  await pause(200)
  expect(vms[0]!.runs).toHaveLength(1)
  await edit(id)
  await serviceUp(ctx, teamWs, id)
  await services.stopServiceSandbox(ctx, alice, teamWs)
  await services.startServiceSandbox(ctx, alice, teamWs)
  await serviceUp(ctx, teamWs, id)
  expect(services.serviceLogs(ctx, alice, teamWs, id, 0).lines.map((line) => line.text)).toContain("customer list")
  expect(services.serviceLogsArePrivate(ctx, row(id))).toBe(true)
})

test("a secret of several lines, such as a private key, is hidden in the logs", async () => {
  const { ctx, alice, team, teamWs, vms, add } = setup()
  const value = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ\nEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----"
  const credential = createCredential(ctx, alice, {
    scope: `group:${team}`,
    kind: "env",
    name: "tls",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [{ key: "TLS_KEY", value, secret: true }],
  })
  setResourceEnabled(ctx, alice, teamWs, "credential", credential, true)
  const id = await add({ credentialIds: [credential] })
  vms[0]!.emit({ event: "log", id, stream: "out", text: `starting with ${value}\n` })
  const lines = () => services.serviceLogs(ctx, alice, teamWs, id, 0).lines.map((line) => line.text)
  await until(() => lines().length > 0, "the output")
  expect(lines()).toEqual(["starting with [REDACTED:tls]", "[REDACTED:tls]", "[REDACTED:tls]", "[REDACTED:tls]"])
})

test("no part of a registry password shows up in the logs when a download error is shortened", async () => {
  const password = "registry-REGISTRY_PASSWORD-secret-value"
  const { ctx, alice, team, teamWs, row } = setup({
    pull: () => {
      throw new Error(`Error: login as ci with ${password} was refused: ${"x".repeat(500 - " was refused: ".length)}`)
    },
  })
  const registry = envCredential(ctx, alice, `group:${team}`, "registry", ["REGISTRY_USERNAME", "REGISTRY_PASSWORD"])
  setResourceEnabled(ctx, alice, teamWs, "credential", registry, true)
  const id = await services.createService(ctx, alice, teamWs, { ...serviceInput({ registryCredentialId: registry }), enabled: true })
  await until(() => row(id).last_error === "image_pull_failed", "the failure")
  expect(services.serviceLogs(ctx, alice, teamWs, id, 0).lines[0]!.text).not.toContain(password.slice(-12))
})

test("a restart whose image can't be downloaded says so instead of counting the old container as restarted", async () => {
  const { ctx, alice, bob, teamWs, vms, row, add, edit } = setup({
    pull: ({ image }) => {
      if (image.endsWith(":nope")) throw new Error("manifest unknown")
    },
  })
  const id = await add()
  expect(await services.restartService(ctx, bob, teamWs, id)).toEqual({ process: { state: "running", exitCode: null }, lastError: null })
  await edit(id, { image: "postgres:nope" })
  await until(() => row(id).last_error === "image_pull_failed", "the failed download")
  expect(await services.restartService(ctx, bob, teamWs, id)).toEqual({ process: { state: "running", exitCode: null }, lastError: "image_pull_failed" })
  expect(vms[0]!.runs).toHaveLength(2)
  const missing = await services.createService(ctx, alice, teamWs, { ...serviceInput({ name: "missing", image: "redis:nope" }), enabled: true })
  await until(() => row(missing).last_error === "image_pull_failed", "the failed download")
  expect(await services.restartService(ctx, bob, teamWs, missing)).toEqual({ process: null, lastError: "image_pull_failed" })
})

test("a service that takes too long to start is given up without taking the other services down", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const { ctx, alice, teamWs, vms, add } = setup({
    run: (service, _vm, signal) =>
      service.name === "slow" ? new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error))) : undefined,
  })
  const db = await add()
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms / 1000))
  const slow = await services.createService(ctx, alice, teamWs, { ...serviceInput({ name: "slow", ports: [6379] }), enabled: true })
  await until(() => serviceProcess(ctx, services.getService(ctx, slow)!)?.state === "crash_loop", "the slow one to be given up")
  expect(services.serviceLogs(ctx, alice, teamWs, slow, 0).lines.at(-1)!.text).toBe("hortus: the service could not start: it took too long")
  expect(serviceProcess(ctx, services.getService(ctx, db)!)?.state).toBe("running")
  expect(vms).toHaveLength(1)
})

test("a service that keeps crashing is reported once and can be restarted", async () => {
  const { ctx, alice, teamWs, vms, row, add, told } = setup()
  const id = await add()
  for (let i = 0; i < 2; i++) vms[0]!.emit({ event: "service", id, state: "crash_loop", exitCode: 1 })
  await until(() => serviceProcess(ctx, row(id))?.state === "crash_loop", "the crash loop")
  expect(told().filter((type) => type === "service_crashed")).toHaveLength(1)
  await services.restartService(ctx, alice, teamWs, id)
  await serviceUp(ctx, teamWs, id)
})

test("a webhook message about a crashing service says which service it is and what happened", async () => {
  const { ctx, alice, vms, add } = setup()
  const platform = await fakePlatform(ctx, { "POST /hooks/team": () => ({ ok: true }) })
  await client(ctx, alice).json("POST", "/api/notification-channels", {
    ownerKind: "user",
    kind: "webhook",
    url: "http://151.101.2.2/hooks/team",
    events: ["*"],
  })
  const id = await add({ name: "orders-db" })
  vms[0]!.emit({ event: "service", id, state: "crash_loop", exitCode: 1 })
  await until(() => platform.calls("POST /hooks/team").length > 0, "the message")
  const body = platform.calls("POST /hooks/team")[0]!.body as Record<string, unknown>
  expect(body).toMatchObject({ event_type: "service_crashed", service_name: "orders-db", last_error: "crash_loop" })
  expect(body.text).toContain("team-ws: orders-db")
})

test("a sandbox that dies is started again with its services", async () => {
  const { ctx, teamWs, vms, add } = setup()
  const id = await add()
  vms[0]!.crash()
  await until(() => vms.length === 2, "the second sandbox")
  await serviceUp(ctx, teamWs, id)
  expect(serviceVmOf(ctx, teamWs)?.error).toBeNull()
})

test("a sandbox that dies during a download isn't reported as a failed download", async () => {
  let downloading = 0
  const { ctx, alice, teamWs, vms, told, row } = setup({ pull: () => (downloading++ ? undefined : new Promise<void>(() => {})) })
  const id = await services.createService(ctx, alice, teamWs, { ...serviceInput(), enabled: true })
  await until(() => downloading === 1, "the download")
  vms[0]!.crash()
  await serviceUp(ctx, teamWs, id)
  expect(row(id).last_error).toBeNull()
  expect(services.serviceLogs(ctx, alice, teamWs, id, 0).lines).toEqual([])
  expect(told()).not.toContain("service_update_failed")
})

test("a disabled owner stops the sandbox, and deleting the workspace removes its services disk", async () => {
  const { ctx, root, alice, aliceWs, vms, add } = setup()
  await add({ mounts: [newVolume("data")] }, aliceWs)
  const disks = join(ctx.workspacesRoot(), ".service_disks")
  expect(readdirSync(disks)).toEqual([aliceWs])
  setUserDisabled(ctx, root, alice.id, true)
  await until(() => vms[0]!.destroyed, "the sandbox to stop")
  expect(serviceVmOf(ctx, aliceWs)).toMatchObject({ status: "stopped", error: "user_disabled" })
  await deleteWorkspace(ctx, root, aliceWs)
  expect(readdirSync(disks)).toEqual([])
  expect(ctx.db.get("SELECT 1 FROM workspace_volumes WHERE workspace_id = ?", aliceWs)).toBeUndefined()
})

test("only so many service sandboxes run at once, and a refused service isn't saved", async () => {
  const { ctx, alice, aliceWs, add } = setup()
  ctx.config.vm.max_service = 1
  await add()
  await expect(services.createService(ctx, alice, aliceWs, { ...serviceInput(), enabled: true })).rejects.toThrow("All service sandboxes")
  expect(services.serviceViews(ctx, [aliceWs])).toEqual([])
})

test("a sandbox stopped by hand stays stopped until a Workspace Admin starts it", async () => {
  const { ctx, root, alice, bob, teamWs, vms, add, edit, told } = setup()
  const id = await add()
  await services.stopServiceSandbox(ctx, alice, teamWs)
  expect(serviceVmOf(ctx, teamWs)).toMatchObject({ status: "stopped", error: "stopped_manually" })
  await edit(id, { command: "changed" })
  await expect(services.restartService(ctx, bob, teamWs, id)).rejects.toThrow("A Workspace Admin can start it.")
  expect(vms).toHaveLength(1)
  await services.startServiceSandbox(ctx, alice, teamWs)
  await serviceUp(ctx, teamWs, id)
  expect(vms[1]!.runs[0]!.command).toEqual(["changed"])
  await services.stopServiceSandbox(ctx, root, teamWs)
  expect(serviceVmOf(ctx, teamWs)?.error).toBe("stopped_by_system_admin")
  expect(told()).toContain("service_vm_stopped")
})

test("Start pressed after Stop holds, also when the sandbox was still starting", async () => {
  let booting = 0
  const releases: (() => void)[] = []
  const { ctx, alice, teamWs, vms } = setup({
    boot: () => {
      if (++booting === 1) return new Promise<void>((resolve) => releases.push(resolve))
    },
  })
  await services.createService(ctx, alice, teamWs, { ...serviceInput(), enabled: true })
  await until(() => booting === 1, "the first start")
  const stop = services.stopServiceSandbox(ctx, alice, teamWs)
  await until(() => serviceVmOf(ctx, teamWs)?.status === "stopped", "the sandbox to show as stopped")
  const start = services.startServiceSandbox(ctx, alice, teamWs)
  await pause(20)
  releases[0]!()
  await Promise.all([stop, start])
  await pause(300)
  expect({ status: serviceVmOf(ctx, teamWs)?.status, error: serviceVmOf(ctx, teamWs)?.error, running: vms.filter((vm) => !vm.destroyed).length }).toEqual({
    status: "running",
    error: null,
    running: 1,
  })
})

test("a stop holds when it comes just as a crashed sandbox is being started again", async () => {
  const { ctx, alice, teamWs, vms, add } = setup()
  await add()
  const state = serviceVmOf(ctx, teamWs)!
  vms[0]!.crash()
  await until(() => state.status === "starting" && !!state.retry, "the retry to be scheduled")
  clearTimeout(state.retry!)
  const again = relaunch(ctx, teamWs)
  await Promise.resolve()
  await services.stopServiceSandbox(ctx, alice, teamWs)
  await again
  await pause(100)
  expect(state).toMatchObject({ status: "stopped", error: "stopped_manually" })
  expect(vms).toHaveLength(1)
})

test("a stop holds when it comes right after Start while a crashed sandbox waits for its next try", async () => {
  const { ctx, alice, teamWs, vms, add } = setup()
  await add()
  const state = serviceVmOf(ctx, teamWs)!
  vms[0]!.crash()
  await until(() => state.status === "starting" && !!state.retry, "the retry to be scheduled")
  const starting = services.startServiceSandbox(ctx, alice, teamWs)
  await Promise.resolve()
  await services.stopServiceSandbox(ctx, alice, teamWs)
  await starting
  await pause(100)
  expect(state).toMatchObject({ status: "stopped", error: "stopped_manually" })
})

test("a stop holds when it comes while Restart still shuts the sandbox down", async () => {
  const { ctx, alice, teamWs, add } = setup()
  await add()
  const rebooting = services.rebootServiceSandbox(ctx, alice, teamWs)
  while (serviceVmOf(ctx, teamWs)!.status !== "stopped") await Promise.resolve()
  await services.stopServiceSandbox(ctx, alice, teamWs)
  await rebooting
  await pause(100)
  expect(serviceVmOf(ctx, teamWs)).toMatchObject({ status: "stopped", error: "stopped_manually" })
})

test("stopping a sandbox that doesn't run changes nothing and tells nobody", async () => {
  let damaged = false
  const { ctx, alice, root, teamWs, volumes, add, told } = setup({
    boot: () => {
      if (damaged) throw new ApiError(503, DISK_DAMAGED, "damaged")
    },
  })
  await add({ mounts: [newVolume("data")] })
  await services.stopServiceSandbox(ctx, alice, teamWs)
  const before = told().length
  await services.stopServiceSandbox(ctx, root, teamWs)
  expect(told()).toHaveLength(before)
  expect(serviceVmOf(ctx, teamWs)?.error).toBe("stopped_manually")
  damaged = true
  await services.startServiceSandbox(ctx, alice, teamWs)
  await until(() => serviceVmOf(ctx, teamWs)?.error === DISK_DAMAGED, "the damage to be noticed")
  await services.stopServiceSandbox(ctx, root, teamWs)
  ctx.config.vm.max_service = 0
  await expect(services.rebootServiceSandbox(ctx, alice, teamWs)).rejects.toThrow("All service sandboxes")
  await services.resetServicesDisk(ctx, alice, teamWs, true)
  expect(volumes(teamWs)).toEqual([])
})

test("stopping the sandbox while it starts doesn't wait for it", async () => {
  const { ctx, alice, teamWs, vms, stopped } = setup({
    boot: ({ signal }) => new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve())),
  })
  await services.createService(ctx, alice, teamWs, { ...serviceInput(), enabled: true })
  expect(serviceVmOf(ctx, teamWs)?.status).toBe("starting")
  await services.stopServiceSandbox(ctx, alice, teamWs)
  await stopped()
  expect(vms).toHaveLength(0)
})

test("services come back after the server restarts, and the sandbox is stopped cleanly on shutdown", async () => {
  const { ctx, teamWs, vms, add } = setup()
  const id = await add()
  await shutdownServices(ctx)
  expect(vms[0]).toMatchObject({ destroyed: true, graceful: true })
  ctx.runtime.serviceVms.clear()
  await autoBootServices(ctx)
  await serviceUp(ctx, teamWs, id)
  expect(vms[1]!.spec.disk?.format).toBe(false)
  expect(vms[1]!.pulls[0]).toMatchObject({ digest: digestOf("docker.io/library/postgres:17"), always: false })
})

test("with container services off, services can only be viewed, turned off, deleted or reset", async () => {
  const { ctx, alice, teamWs, volumes, row, add, off, stopped } = setup()
  const id = await add({ mounts: [newVolume("data")] })
  await services.stopServiceSandbox(ctx, alice, teamWs)
  await stopped()
  ctx.config.services.enabled = false
  const refused = "Container services are turned off on this hortus server."
  await expect(services.createService(ctx, alice, teamWs, { ...serviceInput({ name: "x" }), enabled: false })).rejects.toThrow(refused)
  await expect(services.startServiceSandbox(ctx, alice, teamWs)).rejects.toThrow(refused)
  await expect(services.setServiceEnabled(ctx, alice, teamWs, id, true)).rejects.toThrow(refused)
  await expect(services.pruneImages(ctx, alice, teamWs)).rejects.toThrow("Container services are turned off on this server")
  expect(services.serviceViews(ctx, [teamWs])).toHaveLength(1)
  await off(id)
  await services.resetServicesDisk(ctx, alice, teamWs, true)
  expect(row(id).last_error).toBe("disk_reset")
  expect(volumes(teamWs)).toEqual([])
})

test("a disk whose first format was interrupted is formatted again", () => {
  const { ctx, teamWs } = setup()
  const w = ctx.db.get<never>("SELECT * FROM workspaces WHERE id = ?", teamWs)!
  const disk = prepareDisk(ctx, w)
  expect(disk.format).toBe(true)
  expect(hasDisk(ctx, teamWs)).toBe(false)
  expect(prepareDisk(ctx, w).format).toBe(true)
  diskFormatted(ctx, teamWs)
  expect(prepareDisk(ctx, w).format).toBe(false)
  expect(existsSync(disk.file)).toBe(true)
})
