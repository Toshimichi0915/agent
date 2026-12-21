import { expect, test } from "vitest"

import { setGroupMember } from "../src/daemon/core/groups.ts"
import { deleteScoped, setResourceEnabled, updateCredential, updateMcpServer } from "../src/daemon/core/resources.ts"
import { setUserDisabled } from "../src/daemon/core/users.ts"
import { abortByUser } from "../src/daemon/engine/actions.ts"
import { createSchedule, deleteSchedule, updateSchedule } from "../src/daemon/engine/schedules.ts"
import { createService, deleteService, deleteVolume, voidServiceApprovals } from "../src/daemon/services/services.ts"
import { voidWebApprovals } from "../src/daemon/web/sites.ts"
import type { Approval, PastRequestDetail, PastRequests, Principal } from "../src/shared/model.ts"
import { requestCancelledText, requestOutcomeText } from "../src/shared/wording.ts"
import { client, ORIGIN, status } from "./client.ts"
import { engineWorld, PLAN, say, use } from "./engine-helpers.ts"
import { addApproval, addSession, envCredential, mcpServer } from "./helpers.ts"
import { fakeServiceVms, newVolume, serviceContext, serviceInput, serviceUp } from "./service-helpers.ts"
import { fakeWebVms, freePort, webContext } from "./web-helpers.ts"

type World = ReturnType<typeof engineWorld>

const only = async (w: World, id: string): Promise<Approval> => (await w.detail(id)).approvals[0]!
const search = (w: World, query: Record<string, string> = {}, as = w.alice) =>
  client(w.ctx, as).json<PastRequests>("GET", `/api/approvals?${new URLSearchParams(query)}`)
const open = (w: World, id: string, as = w.alice) => client(w.ctx, as).json<PastRequestDetail>("GET", `/api/approvals/${id}`)

async function planWith(...names: string[]) {
  const w = engineWorld([use(["submit_plan", { markdown: PLAN, credentials: names }]), say("done")])
  const ids = names.map((name) => envCredential(w.ctx, w.alice, `group:${w.team}`, name, [`${name.toUpperCase()}_TOKEN`]))
  for (const id of ids) w.enable("credential", id)
  const session = await w.start({ text: "fix it" })
  return { w, ids, session }
}

const SCHEDULE = {
  name: "nightly",
  prompt: "Look for new issues.",
  rrule: "FREQ=DAILY",
  dtstart: "2030-01-01T09:00:00",
  tzid: "UTC",
  max_runtime_min: 30,
  mode: "plan",
}

function addSchedule(w: World) {
  return createSchedule(w.ctx, w.alice, w.teamWs, {
    name: "nightly",
    mode: "plan",
    prompt: "The old prompt.",
    rrule: "FREQ=DAILY",
    dtstart: "2030-01-01T09:00:00",
    tzid: "UTC",
    credentialIds: [],
    mcpServerIds: [],
    maxRuntimeMin: 30,
    enabled: true,
  })
}

test("an approved plan keeps both what the agent asked for and what the approver changed", async () => {
  const { w, ids, session } = await planWith("deploy", "billing")
  const pending = await only(w, session)
  expect(pending.record).toBeNull()

  await w.decide(session, { decision: "approve", planMd: `${PLAN}\n- add a test`, credentialIds: [ids[1]], mcpServerIds: [] })
  const a = await only(w, session)
  expect(a.payload).toMatchObject({ planMd: PLAN, credentialIds: ids })
  expect(a.record!.edits).toEqual({ planMd: `${PLAN}\n- add a test`, credentialIds: [ids[1]] })
  expect(requestOutcomeText(a)).toBe("Approved with changes")
})

test("a plan approved as it was asked is not reported as changed", async () => {
  const { w, ids, session } = await planWith("deploy", "billing")
  await w.decide(session, { decision: "approve", planMd: `${PLAN}\n`, credentialIds: ids.toReversed(), mcpServerIds: [] })
  const a = await only(w, session)
  expect(a.record!.edits).toEqual({})
  expect(requestOutcomeText(a)).toBe("Approved")
})

test("a plan sent back is recorded as changes requested, with the note", async () => {
  const { w, session } = await planWith()
  w.llm.script.splice(0, 1, say("Understood."))
  await w.decide(session, { decision: "reject", reason: "Split it in two." })
  expect(await search(w)).toMatchObject({ requests: [{ title: "Plan", outcomeText: "Changes requested", summary: "Fix the bug.", decidedBy: "alice" }] })
  expect((await only(w, session)).reason).toBe("Split it in two.")
})

test("a record keeps the names and details from when it was decided, after they are changed or deleted", async () => {
  const w = engineWorld([use(["request_mcp_server", { name: "docs", reason: "to read the guide" }]), say("thanks")])
  const id = mcpServer(w.ctx, w.alice, `group:${w.team}`, "docs")
  w.enable("mcp_server", id)
  const session = await w.start({ text: "go", entryMode: "direct_execution" })
  const base = { description: "Product guide", confidentiality: "PRIVATE" as const, acl: [], integrity: "TAINTED" as const, headers: [] }
  updateMcpServer(w.ctx, w.alice, id, { ...base, name: "docs2", url: "https://docs.example.com/mcp" })
  await w.decide(session, { decision: "approve" })
  const decided = { id, kind: "mcp_server", name: "docs2", description: "Product guide", detail: "https://docs.example.com/mcp", integrity: "TAINTED" }
  expect((await only(w, session)).record!.items).toEqual([decided])

  updateMcpServer(w.ctx, w.alice, id, { ...base, name: "docs3", url: "https://other.example.com/mcp" })
  expect((await only(w, session)).record!.items).toEqual([decided])
  deleteScoped(w.ctx, w.alice, "mcp_server", id)
  expect((await only(w, session)).record!.items).toEqual([decided])
})

test("a record never contains the secret values of a credential", async () => {
  const { w, session } = await planWith("deploy")
  await w.decide(session, { decision: "approve" })
  const item = (await only(w, session)).record!.items[0]!
  expect(item).toMatchObject({ name: "deploy", detail: "DEPLOY_TOKEN", credentialKind: "env" })
  expect(w.ctx.db.get<{ record: string }>("SELECT record FROM approvals")!.record).not.toContain("secret-value")
})

test("someone who may no longer see a credential doesn't get its name from a past request, and can't find the request by it", async () => {
  const w = engineWorld([use(["submit_plan", { markdown: PLAN, credentials: ["vault"] }]), say("done")])
  const team: Principal[] = [{ kind: "group", id: w.team }]
  const id = envCredential(w.ctx, w.root, `group:${w.team}`, "vault", ["VAULT_TOKEN"], team)
  w.enable("credential", id)
  const session = await w.start({ text: "fix it" })
  await w.decide(session, { decision: "reject", reason: "no" })
  const request = (await search(w, { q: "vault" }, w.bob)).requests[0]!
  expect((await open(w, request.id, w.bob)).approval.record!.items).toMatchObject([{ name: "vault", detail: "VAULT_TOKEN" }])

  setResourceEnabled(w.ctx, w.alice, w.teamWs, "credential", id, false)
  updateCredential(w.ctx, w.root, id, {
    name: "vault",
    description: "",
    confidentiality: "PRIVATE",
    acl: [{ kind: "user", id: w.alice.id }],
    targetDomains: [],
    env: [{ key: "VAULT_TOKEN", value: "another-secret-value", secret: true }],
  })
  expect((await open(w, request.id, w.bob)).approval.record!.items).toEqual([])
  expect((await search(w, { q: "vault" }, w.bob)).requests).toEqual([])
  expect((await search(w, { q: "vault" }, w.root)).requests).toEqual([])
})

test("only members of the workspace can list, search or open its past requests", async () => {
  const { w, session } = await planWith()
  await w.decide(session, { decision: "approve" })
  const { id } = (await search(w, {}, w.bob)).requests[0]!
  expect((await open(w, id, w.bob)).approval.payload.planMd).toBe(PLAN)
  expect(await search(w, {}, w.carol)).toEqual({ requests: [], matching: 0, total: 0, deciders: [] })
  expect(await search(w, { workspace_id: w.teamWs }, w.carol)).toMatchObject({ requests: [], total: 0 })
  expect(await status(open(w, id, w.carol))).toBe(404)
  expect(await status(open(w, id, w.root))).toBe(404)

  setGroupMember(w.ctx, w.root, w.team, w.carol.id, false)
  expect((await search(w, {}, w.carol)).total).toBe(1)
})

test("a request still waiting for a decision is not a past request", async () => {
  const { w, session } = await planWith()
  expect(await search(w)).toMatchObject({ requests: [], total: 0 })
  expect(await status(open(w, w.pending(session)!.id))).toBe(404)
})

test("a schedule change keeps the earlier settings, also after the schedule is changed again or deleted", async () => {
  const w = engineWorld()
  const id = addSchedule(w)
  w.llm.script.push(use(["request_schedule_update", { ...SCHEDULE, schedule: id, reason: "as asked" }]), say("ok"))
  const session = await w.start({ text: "change it" })
  const { schedule } = JSON.parse(w.pending(session)!.payload)
  const edited = { ...schedule, enabled: true, prompt: "Look for new issues and label them." }
  await w.decide(session, { decision: "approve", schedule: edited })
  const a = await only(w, session)
  expect(a.record).toMatchObject({ schedule: { prompt: "Look for new issues and label them." }, edits: { schedule: ["prompt"] } })
  expect(a.payload.schedule).toMatchObject({ prompt: SCHEDULE.prompt, target: { before: { prompt: "The old prompt." } } })

  deleteSchedule(w.ctx, w.alice, w.teamWs, id, false)
  expect((await only(w, session)).record).toEqual(a.record)
})

test("deleting the schedule a request would change cancels the request, which still shows the schedule's settings", async () => {
  const w = engineWorld()
  const id = addSchedule(w)
  w.llm.script.push(use(["request_schedule_update", { ...SCHEDULE, schedule: id, reason: "as asked" }]))
  const session = await w.start({ text: "change it" })
  deleteSchedule(w.ctx, w.alice, w.teamWs, id, false)
  const a = await only(w, session)
  expect(a).toMatchObject({ status: "voided", payload: { schedule: { target: { before: { name: "nightly", prompt: "The old prompt." } } } } })
  expect(requestCancelledText(a, false)).toBe("The schedule it would have changed was deleted.")
  expect((await search(w, { outcome: "cancelled", q: "nightly" })).matching).toBe(1)
})

test("editing a schedule while a change request waits cancels the request", async () => {
  const w = engineWorld()
  const id = addSchedule(w)
  w.llm.script.push(use(["request_schedule_update", { ...SCHEDULE, schedule: id, reason: "as asked" }]), say("ok"))
  const session = await w.start({ text: "change it" })
  updateSchedule(w.ctx, w.alice, w.teamWs, id, {
    name: "nightly",
    mode: "plan",
    prompt: "Edited meanwhile.",
    rrule: "FREQ=DAILY",
    dtstart: "2030-01-01T09:00:00",
    tzid: "UTC",
    credentialIds: [],
    mcpServerIds: [],
    maxRuntimeMin: 30,
    enabled: true,
  } as Parameters<typeof updateSchedule>[4])
  expect(w.pending(session)).toBeUndefined()
  const a = await only(w, session)
  expect(a.payload.schedule!.target!.before!.prompt).toBe("The old prompt.")
  expect(requestCancelledText(a, false)).toBe("The schedule was changed while the request was waiting.")
})

test("an approved web app keeps the settings it was started with and marks the ones the approver changed", async () => {
  const port = await freePort()
  const w = engineWorld([use(["request_web_site", { name: "dash", command: "npm start", port, visibility: "public", reason: "demo" }]), say("up")])
  webContext(w.ctx, ORIGIN)
  const sessionBoot = w.ctx.bootVm
  fakeWebVms(w.ctx)
  const webBoot = w.ctx.bootVm
  w.ctx.bootVm = (spec) => (spec.kind === "web" ? webBoot(spec) : sessionBoot(spec))
  const session = await w.start({ text: "host it" })
  await w.decide(session, {
    decision: "approve",
    site: { name: "dash", subdomain: "", command: "npm start", port, cwd: ".", visibility: "private", credentialIds: [] },
  })
  const { record } = await only(w, session)
  expect(record).toMatchObject({ edits: { site: ["visibility"] }, site: { visibility: "private", port }, webDomain: "apps.test" })
  expect(record!.site!.subdomain).toMatch(/^dash-/)
  expect((await search(w, { q: `https://${record!.site!.subdomain}.apps.test/` })).matching).toBe(1)
})

const CACHE = { name: "cache", image: "redis:8", ports: [6379], volumes: [{ name: "shared", mount_path: "/data", read_only: true }], reason: "to go faster" }

test("an approved service keeps the settings it was started with, marks what the approver changed and names what either of them picked", async () => {
  const w = engineWorld([use(["request_service", CACHE]), say("up")])
  serviceContext(w.ctx)
  fakeServiceVms(w.ctx)
  const owner = await createService(w.ctx, w.alice, w.teamWs, {
    ...serviceInput({ name: "old", mounts: [newVolume("shared"), newVolume("spare", "/spare")] }),
    enabled: true,
  })
  await serviceUp(w.ctx, w.teamWs, owner)
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "cache-login", ["REDIS_PASSWORD"])
  w.enable("credential", credential)
  const session = await w.start({ text: "add a cache" })
  const { fromMode, ...asked } = JSON.parse(w.pending(session)!.payload).service
  expect(fromMode).toBe("plan")
  const spare = w.ctx.db.get<{ id: string }>("SELECT id FROM workspace_volumes WHERE name = 'spare'")!.id
  const mounts = [{ volumeId: spare, newName: "", mountPath: "/data", readOnly: true }]
  await w.decide(session, { decision: "approve", service: { ...asked, command: " redis-server ", credentialIds: [credential], mounts } })

  const a = await only(w, session)
  expect(a.payload.service).toEqual({ ...asked, fromMode })
  expect(a.record!.service).toEqual({ ...asked, command: "redis-server", credentialIds: [credential], mounts })
  expect(a.record!.edits.service!.toSorted()).toEqual(["command", "credentialIds", "mounts"])
  expect(a.record!.items.map((item) => item.name).toSorted()).toEqual(["cache-login", "shared", "spare"])
  expect(requestOutcomeText(a)).toBe("Approved with changes")
  expect(await search(w, { q: "cache.service.hortus:6379 redis-server spare" })).toMatchObject({ requests: [{ summary: "cache (redis:8)" }] })

  for (const { id } of w.ctx.db.all<{ id: string }>("SELECT id FROM workspace_services")) await deleteService(w.ctx, w.alice, w.teamWs, id)
  await deleteVolume(w.ctx, w.alice, w.teamWs, spare)
  deleteScoped(w.ctx, w.alice, "credential", credential)
  expect((await only(w, session)).record).toEqual(a.record)
})

test("a service approved as it was asked is not reported as changed", async () => {
  const w = engineWorld([use(["request_service", { ...CACHE, volumes: [{ name: "cache-data", mount_path: "/data" }] }]), say("up")])
  serviceContext(w.ctx)
  fakeServiceVms(w.ctx)
  const session = await w.start({ text: "add a cache" })
  await w.decide(session, { decision: "approve" })
  const a = await only(w, session)
  expect(a.record).toMatchObject({ edits: {}, service: { name: "cache", mounts: [{ volumeId: null, newName: "cache-data" }] } })
  expect(requestOutcomeText(a)).toBe("Approved")
  await serviceUp(w.ctx, w.teamWs, w.ctx.db.get<{ id: string }>("SELECT id FROM workspace_services")!.id)
})

test("a cancelled request says why it was cancelled", async () => {
  const aborted = await planWith()
  abortByUser(aborted.w.ctx, aborted.w.bob, aborted.session)
  expect(requestCancelledText(await only(aborted.w, aborted.session), false)).toBe("bob aborted the session.")
  expect(requestCancelledText(await only(aborted.w, aborted.session), true)).toBe("bob aborted the run.")

  const off = await planWith("deploy")
  setResourceEnabled(off.w.ctx, off.w.alice, off.w.teamWs, "credential", off.ids[0]!, false)
  expect(requestCancelledText(await only(off.w, off.session), false)).toBe("Credential “deploy” was turned off for this workspace, deleted or restricted.")

  const deleted = await planWith("deploy")
  deleteScoped(deleted.w.ctx, deleted.w.alice, "credential", deleted.ids[0]!)
  expect(requestCancelledText(await only(deleted.w, deleted.session), false)).toContain("“deploy”")

  const w = engineWorld([use(["submit_plan", { markdown: PLAN }])])
  const session = await w.start({ text: "fix it" }, w.bob)
  setUserDisabled(w.ctx, w.root, w.bob.id, true)
  expect(requestCancelledText(await only(w, session), false)).toBe("The account of the person the agent was working for was disabled.")

  const site = addSession(w.ctx, w.teamWs, { actor: w.alice })
  addApproval(w.ctx, site, "web_site_register", { site: { name: "dash", subdomain: "", command: "x", port: 3000, cwd: ".", credentialIds: [] } })
  voidWebApprovals(w.ctx)
  expect(requestCancelledText(await only(w, site), false)).toBe("Web hosting was turned off on this server.")

  const services = engineWorld([use(["request_service", { ...CACHE, volumes: [] }])])
  serviceContext(services.ctx)
  const service = await services.start({ text: "add a cache" })
  services.ctx.config.services.enabled = false
  voidServiceApprovals(services.ctx)
  expect(requestCancelledText(await only(services, service), false)).toBe("Container services were turned off on this server.")
})

test("a record lists what the agent had read before it asked, not what it read later", async () => {
  const w = engineWorld([use(["submit_plan", { markdown: PLAN }]), say("done")])
  w.llm.script.unshift(use(["Read", { path: "/workspace/a.ts" }]))
  const session = await w.start({ text: "fix it" })
  await w.decide(session, { decision: "approve" })
  w.ctx.db.run(
    "INSERT INTO session_accesses (session_id, source_kind, source_ref, confidentiality, integrity, first_seen) VALUES (?, 'web', 'https://later.example', 'PUBLIC', 'TAINTED', ?)",
    session,
    new Date().toISOString(),
  )
  expect((await only(w, session)).record!.read).toEqual({ accesses: [], workspaceFiles: true, autoLoaded: { files: [], listed: [], skills: 0 } })
})

test("a request decided before records were kept is marked incomplete and shows what is known", async () => {
  const w = engineWorld()
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })
  const id = addApproval(w.ctx, session, "plan_to_execution", { planMd: PLAN, credentialIds: [credential], mcpServerIds: [] }, w.alice)
  w.ctx.db.run("UPDATE approvals SET status = 'approved', decided_by_user_id = ?, decided_at = created WHERE id = ?", w.alice.id, id)
  expect((await open(w, id)).approval.record).toMatchObject({ incomplete: true, edits: {}, items: [{ name: "deploy" }] })
  expect((await search(w, { q: "deploy" })).requests).toMatchObject([{ id, outcomeText: "Approved" }])
})

test("past requests can be searched by the text a person sees, filtered, and listed newest first", async () => {
  const w = engineWorld()
  const add = (kind: Parameters<typeof addApproval>[2], payload: object, set: { status: string; by?: string; at: string; reason?: string }) => {
    const id = addApproval(w.ctx, addSession(w.ctx, w.teamWs, { actor: w.bob }), kind, payload, w.bob)
    w.ctx.db.run(
      "UPDATE approvals SET status = ?, decided_by_user_id = ?, decided_at = ?, reason = ? WHERE id = ?",
      set.status,
      set.by ?? null,
      set.at,
      set.reason ?? null,
      id,
    )
    return id
  }
  const plan = add(
    "plan_to_execution",
    { planMd: "## Summary\nAdd a limit to `POST /v1/sync`." },
    { status: "approved", by: w.alice.id, at: "2026-01-03T00:00:00Z" },
  )
  const command = { toolName: "Bash", args: { command: 'git commit -m "bump version" && git push' }, reason: "Pushes." }
  const pause = add("classifier_override", command, { status: "approved", by: w.bob.id, at: "2026-01-02T00:00:00Z" })
  const rollback = add(
    "rollback_to_plan",
    { reason: "The API changed." },
    { status: "rejected", by: w.alice.id, at: "2026-01-01T00:00:00Z", reason: "Keep going" },
  )
  const ids = async (query: Record<string, string>) => (await search(w, query)).requests.map((r) => r.id)

  expect(await ids({})).toEqual([plan, pause, rollback])
  expect(await ids({ q: "Add a limit to POST /v1/sync." })).toEqual([plan])
  expect(await ids({ q: "Plan · approved by ALICE" })).toEqual([plan])
  expect(await ids({ q: 'git commit -m "bump version"' })).toEqual([pause])
  expect(await ids({ q: "allowed once" })).toEqual([pause])
  expect(await ids({ q: "keep going" })).toEqual([rollback])
  expect(await ids({ q: "kubernetes" })).toEqual([])
  expect(await ids({ outcome: "approved" })).toEqual([plan, pause])
  expect(await ids({ outcome: "rejected" })).toEqual([rollback])
  expect(await ids({ outcome: "changes_requested" })).toEqual([])
  expect(await ids({ kind: "rollback_to_plan" })).toEqual([rollback])
  expect(await ids({ decided_by: w.bob.id })).toEqual([pause])
  expect(await ids({ workspace_id: w.aliceWs })).toEqual([])
  expect(await search(w, { limit: "1" })).toMatchObject({
    requests: [{ id: plan }],
    matching: 3,
    total: 3,
    deciders: [
      { id: w.alice.id, username: "alice" },
      { id: w.bob.id, username: "bob" },
    ],
  })
  expect(await status(search(w, { outcome: "nope" }))).toBe(400)
})
