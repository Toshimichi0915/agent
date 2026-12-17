import { expect, test } from "vitest"

import { createCliApp } from "../src/daemon/cli-server.ts"
import { serviceVmOf } from "../src/daemon/services/sandbox.ts"
import * as services from "../src/daemon/services/services.ts"
import { world } from "./helpers.ts"
import { fakeServiceVms, newVolume, serviceContext, serviceInput, serviceUp } from "./service-helpers.ts"
import { until } from "./web-helpers.ts"

async function setup() {
  const w = world()
  serviceContext(w.ctx)
  const vms = fakeServiceVms(w.ctx)
  const id = await services.createService(w.ctx, w.alice, w.teamWs, { ...serviceInput({ mounts: [newVolume("pg")] }), enabled: true })
  await serviceUp(w.ctx, w.teamWs, id)
  const app = createCliApp(w.ctx)
  const post = async (path: string, body: object = {}) => {
    const res = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: w.teamWs, ...body }),
    })
    return { status: res.status, body: (await res.json()) as any }
  }
  return { ...w, vms, id, post }
}

test("the operator sees services, restarts and updates them, and reads their output by name or id", async () => {
  const { ctx, teamWs, vms, id, post } = await setup()
  expect((await post("/service/status")).body.workspaces).toEqual([{ id: teamWs, name: "team-ws", services: 1, enabled: 1, status: "running", error: null }])
  expect((await post("/service/list")).body).toMatchObject({ services: [{ id, name: "db" }], volumes: [{ name: "pg" }] })
  expect((await post("/service/restart", { service: "db" })).body).toMatchObject({ name: "db", process: { state: "running" } })
  await until(() => vms[0]!.runs.length === 2, "the restart")
  await serviceUp(ctx, teamWs, id)
  expect((await post("/service/pull", { service: id })).body).toEqual({ name: "db" })
  expect((await post("/service/logs", { service: "db" })).body.lines).toEqual([])
  expect((await post("/service/logs", { service: "nope" })).body.error).toBe("Service was not found.")
})

test("the operator stops and starts the sandbox, deletes a volume and resets the disk", async () => {
  const { ctx, alice, teamWs, id, post } = await setup()
  expect((await post("/service/stop")).status).toBe(200)
  expect(serviceVmOf(ctx, teamWs)).toMatchObject({ status: "stopped", error: "stopped_by_system_admin" })
  expect((await post("/volume/delete", { volume: "pg" })).status).toBe(409)
  await services.updateService(ctx, alice, teamWs, id, { ...serviceInput(), enabled: true })
  expect((await post("/volume/delete", { volume: "pg" })).body).toEqual({ name: "pg" })
  expect((await post("/service/disk-reset", { force: true })).status).toBe(409)
  await services.setServiceEnabled(ctx, alice, teamWs, id, false)
  expect((await post("/service/disk-reset", { force: true })).status).toBe(200)
  await services.setServiceEnabled(ctx, alice, teamWs, id, true)
  await serviceUp(ctx, teamWs, id)
  expect((await post("/service/reboot")).status).toBe(200)
})

test("the operator sees and empties the image cache", async () => {
  const { post } = await setup()
  expect((await post("/oci-cache/status")).body).toMatchObject({ on: true, bytes: 0 })
  expect((await post("/oci-cache/purge")).body).toEqual({ freedBytes: 0 })
})
