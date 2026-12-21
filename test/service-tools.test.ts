import { expect, test } from "vitest"

import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { revalidate } from "../src/daemon/core/revalidate.ts"
import { json } from "../src/daemon/db/index.ts"
import { serviceVmOf } from "../src/daemon/services/sandbox.ts"
import * as services from "../src/daemon/services/services.ts"
import type { ApprovalPayload, SessionDetail, Snapshot } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { engineWorld, say, toolNames, use } from "./engine-helpers.ts"
import { envCredential, notificationsOf } from "./helpers.ts"
import { fakeServiceVms, newVolume, serviceContext, serviceInput, serviceUp, type FakeGuest } from "./service-helpers.ts"
import { until } from "./web-helpers.ts"

function setup(script: Parameters<typeof engineWorld>[0], guest: FakeGuest = {}) {
  const w = engineWorld(script)
  serviceContext(w.ctx)
  const serviceVms = fakeServiceVms(w.ctx, guest)
  const add = async (overrides = {}) => {
    const id = await services.createService(w.ctx, w.alice, w.teamWs, { ...serviceInput(overrides), enabled: true })
    await serviceUp(w.ctx, w.teamWs, id)
    return id
  }
  const secret = (name: string, keys: string[]) => {
    const id = envCredential(w.ctx, w.alice, `group:${w.team}`, name, keys)
    w.enable("credential", id)
    return id
  }
  const result = async (id: string, name: string) =>
    (await w.events(id)).filter((e) => e.kind === "tool_result" && e.name === name).at(-1) as { output: string; isError?: boolean }
  return { ...w, serviceVms, add, secret, result }
}

const POSTGRES = { name: "db", image: "postgres:17", ports: [5432], volumes: [{ name: "pg", mount_path: "/data" }], reason: "the app needs a database" }

test("service tools and their instructions are offered only when container services are on, and service_restart only in Execution", async () => {
  const w = setup([say("ok"), say("ok"), say("ok")])
  await w.start({ text: "hi" })
  expect(toolNames(w.llm.calls[0]!)).toEqual(expect.arrayContaining(["service_list", "service_logs", "request_service"]))
  expect(toolNames(w.llm.calls[0]!)).not.toContain("service_restart")
  expect(w.llm.calls[0]!.system).not.toContain("service_restart")
  await w.start({ text: "go", entryMode: "direct_execution" })
  expect(toolNames(w.llm.calls[1]!)).toContain("service_restart")
  expect(w.llm.calls[1]!.system).toContain("service_restart")
  w.ctx.config.services.enabled = false
  await w.start({ text: "hi" })
  expect(toolNames(w.llm.calls[2]!).filter((name) => name.includes("service"))).toEqual([])
  expect(w.llm.calls[2]!.system).not.toContain("service.hortus")
})

test("the agent asks for a service, a member can only reject it, and a Workspace Admin's approval starts it", async () => {
  const w = setup([use(["request_service", { ...POSTGRES, command: ["postgres", "-c", "a b"], credentials: ["pw"] }]), say("It is up.")])
  const pw = w.secret("pw", ["POSTGRES_PASSWORD"])
  const id = await w.start({ text: "add a database" }, w.bob)
  expect(w.row(id).status).toBe("awaiting_approval")
  expect(json<ApprovalPayload>(w.pending(id)!.payload).service).toMatchObject({
    name: "db",
    image: "postgres:17",
    command: "postgres -c 'a b'",
    credentialIds: [pw],
    mounts: [{ volumeId: null, newName: "pg", mountPath: "/data", readOnly: false }],
    fromMode: "plan",
  })
  expect(notificationsOf(w.ctx, w.alice.id).map((n) => n.event_type)).toContain("service_approval_needed")
  const approvalId = w.pending(id)!.id
  const bob = client(w.ctx, w.bob)
  const card = (await bob.json<SessionDetail>("GET", `/api/sessions/${id}`)).approvals.find((approval) => approval.id === approvalId)!
  expect(card).toMatchObject({ canDecide: true, canApprove: false })
  expect((await bob("POST", `/api/approvals/${approvalId}/decide`, { decision: "approve" })).status).toBe(403)
  await w.decide(id, { decision: "approve" })
  const answer = JSON.parse((await w.result(id, "request_service")).output)
  expect(answer).toMatchObject({ name: "db", addresses: ["db.service.hortus:5432"], status: "starting" })
  await serviceUp(w.ctx, w.teamWs, answer.service_id)
  expect(w.serviceVms[0]!.runs[0]).toMatchObject({ command: ["postgres", "-c", "a b"], env: { POSTGRES_PASSWORD: "pw-POSTGRES_PASSWORD-secret-value" } })
})

test("an approver can change the request and attach any credential of the workspace", async () => {
  const w = setup([use(["request_service", POSTGRES]), say("ok")])
  const password = w.secret("password", ["POSTGRES_PASSWORD"])
  const off = w.secret("off", ["OTHER"])
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "credential", off, false)
  const id = await w.start({ text: "add a database" })
  const asked = json<ApprovalPayload>(w.pending(id)!.payload).service!
  const spec = { ...asked, fromMode: undefined }
  const decide = (service: object) => w.api("POST", `/api/approvals/${w.pending(id)!.id}/decide`, { decision: "approve", service })
  for (const extra of [{ credentialIds: [off] }, { registryCredentialId: off }]) {
    const refused = await decide({ ...spec, ...extra })
    expect(refused.status).toBe(400)
    expect(JSON.stringify(await refused.json())).toContain("no longer available in this workspace")
  }
  await w.decide(id, { decision: "approve", service: { ...spec, name: "main", memoryMb: 256, credentialIds: [password] } })
  expect(services.serviceViews(w.ctx, [w.teamWs])).toMatchObject([{ name: "main", memoryMb: 256, credentialIds: [password] }])
})

test("a service that was approved but can't be added leaves the request open so it can be fixed", async () => {
  const w = setup([use(["request_service", POSTGRES]), say("ok")])
  const id = await w.start({ text: "add a database" })
  await w.add({ ports: [1] })
  const approvalId = w.pending(id)!.id
  expect((await w.api("POST", `/api/approvals/${approvalId}/decide`, { decision: "approve" })).status).toBe(400)
  expect(w.pending(id)!.id).toBe(approvalId)
})

test("requests that can't work are answered right away", async () => {
  const w = setup([
    use(["request_service", { ...POSTGRES, name: "Bad Name" }]),
    use(["request_service", { ...POSTGRES, credentials: ["missing"] }]),
    use(["request_service", { ...POSTGRES, env_vars: { HTTP_PROXY: "x", "bad key": "y" } }]),
    say("Oops."),
  ])
  const id = await w.start({ text: "add it" })
  const results = (await w.events(id)).filter((e) => e.kind === "tool_result") as unknown as { isError: boolean; output: string }[]
  expect(results.map((result) => result.isError)).toEqual([true, true, true])
  expect(w.pending(id)).toBeUndefined()
})

test("an empty registry_credential on a new service means none", async () => {
  const w = setup([use(["request_service", { ...POSTGRES, registry_credential: "" }])])
  const session = await w.start({ text: "add a database" })
  expect(JSON.parse(w.pending(session)!.payload).service.registryCredentialId).toBeNull()
})

test("a request is dropped when services are turned off, and when a credential it uses is turned off", async () => {
  const w = setup([use(["request_service", { ...POSTGRES, credentials: ["pw"] }]), use(["request_service", POSTGRES]), say("ok")])
  const pw = w.secret("pw", ["PASSWORD"])
  const first = await w.start({ text: "add it" })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "credential", pw, false)
  revalidate(w.ctx)
  expect(w.pending(first)).toBeUndefined()
  await w.idle()
  const second = await w.start({ text: "add it" })
  expect(w.pending(second)?.kind).toBe("service_register")
  w.ctx.config.services.enabled = false
  services.voidServiceApprovals(w.ctx)
  await w.idle()
  expect(w.pending(second)).toBeUndefined()
  expect(w.row(second).status).toBe("waiting")
})

test("service_list, service_logs and service_restart report on the workspace's services", async () => {
  const w = setup([
    use(["service_list", {}]),
    use(["service_logs", { service: "db", lines: 5 }]),
    use(["service_restart", { service: "db" }]),
    use(["service_logs", { service: "nope" }]),
    say("Restarted."),
  ])
  const service = await w.add({ env: [{ key: "MODE", value: "dev" }], mounts: [newVolume("pg")] })
  w.serviceVms[0]!.emit({ event: "log", id: service, stream: "out", text: "ready to accept connections\n" })
  await until(() => services.serviceLogs(w.ctx, w.alice, w.teamWs, service, 0).lines.length > 0, "the output")
  const id = await w.start({ text: "restart the database", entryMode: "direct_execution" })
  expect(JSON.parse((await w.result(id, "service_list")).output)).toMatchObject({
    services: [
      {
        id: service,
        name: "db",
        status: "running",
        addresses: ["db.service.hortus:5432"],
        env_vars: { MODE: "dev" },
        volumes: [{ name: "pg", mount_path: "/data", read_only: false }],
        entrypoint: null,
        memory_mb: null,
      },
    ],
  })
  expect((await w.detail(id)).accesses).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: "service_logs", label: "db", integrity: "TAINTED", confidentiality: "PUBLIC" })]),
  )
  expect((await w.result(id, "service_restart")).output).toBe("Restarted db. It is running at db.service.hortus:5432.")
  expect(w.serviceVms[0]!.runs).toHaveLength(2)
  const logs = (await w.events(id)).filter((e) => e.kind === "tool_result" && e.name === "service_logs") as unknown as { output: string; isError: boolean }[]
  expect(logs[0]!.output).toContain("ready to accept connections")
  expect(logs[1]).toMatchObject({ isError: true })
})

test("restarting a service needs a safety check only when a service holds credentials or may reach the internal network", async () => {
  const w = setup([use(["service_restart", { service: "db" }]), say("ok"), use(["service_restart", { service: "db" }]), say("ok")])
  const service = await w.add()
  const checks = () => w.llm.safety.length
  const run = async () => {
    const before = checks()
    await w.start({ text: "restart it", entryMode: "direct_execution" })
    return checks() - before
  }
  const plain = await run()
  const pw = w.secret("pw", ["PASSWORD"])
  await services.updateService(w.ctx, w.alice, w.teamWs, service, { ...serviceInput({ credentialIds: [pw] }), enabled: true })
  await until(() => w.serviceVms[0]!.runs.length === 3, "the new settings")
  expect(await run()).toBeGreaterThan(plain)
})

test("service_restart can't start a sandbox that a person stopped", async () => {
  const w = setup([use(["service_restart", { service: "db" }]), say("ok")])
  await w.add()
  await services.stopServiceSandbox(w.ctx, w.alice, w.teamWs)
  const id = await w.start({ text: "restart it", entryMode: "direct_execution" })
  expect(await w.result(id, "service_restart")).toMatchObject({ isError: true })
  expect(serviceVmOf(w.ctx, w.teamWs)?.status).toBe("stopped")
  expect(w.serviceVms).toHaveLength(1)
})

test("the Console can manage services over HTTP and sees them in its snapshot", async () => {
  const w = setup([])
  const base = `/api/workspaces/${w.teamWs}`
  const bob = client(w.ctx, w.bob)
  const carol = client(w.ctx, w.carol)
  const body = { name: "db", image: "postgres:17", ports: [5432], mounts: [newVolume("pg")], enabled: true }
  expect((await bob("POST", `${base}/services`, body)).status).toBe(403)
  const { id } = await w.api.json<{ id: string }>("POST", `${base}/services`, body)
  await serviceUp(w.ctx, w.teamWs, id)
  const snapshot = await bob.json<Snapshot>("GET", "/api/snapshot")
  expect(snapshot.services).toMatchObject([{ id, name: "db", enabled: true, process: { state: "running" } }])
  expect(snapshot.serviceVolumes).toMatchObject([{ name: "pg", lastServiceName: "db" }])
  expect(snapshot.serviceSandboxes).toMatchObject([{ workspaceId: w.teamWs, status: "running" }])
  expect(snapshot.serviceSettings).toMatchObject({ enabled: true })
  expect(snapshot.admin).toBeNull()
  expect((await carol.json<Snapshot>("GET", "/api/snapshot")).services).toEqual([])
  expect((await carol("GET", `${base}/services/${id}/logs`)).status).toBe(404)
  expect(await bob.json("POST", `${base}/services/${id}/restart`)).toMatchObject({ process: { state: "running" } })
  expect((await bob("POST", `${base}/services/${id}/pull`)).status).toBe(403)
  expect(await w.api.json("POST", `${base}/services/images/prune`)).toEqual({ freedBytes: 1024 })
  await w.api.json("PUT", `${base}/services/${id}`, { ...body, mounts: [] })
  const volume = snapshot.serviceVolumes[0]!.id
  await w.api.json("DELETE", `${base}/volumes/${volume}`)
  await w.api.json("POST", `${base}/services/${id}/enabled`, { enabled: false })
  await until(() => serviceVmOf(w.ctx, w.teamWs)?.status === "stopped", "the sandbox to stop")
  await w.api.json("DELETE", `${base}/services/${id}`)
  expect((await w.api.json<Snapshot>("GET", "/api/snapshot")).services).toEqual([])
  expect((await bob("GET", "/api/admin/oci-cache/status")).status).toBe(403)
  expect(await client(w.ctx, w.root).json("GET", "/api/admin/oci-cache/status")).toMatchObject({ bytes: 0 })
})
