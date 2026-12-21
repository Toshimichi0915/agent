import { expect, test } from "vitest"

import { recordAccess } from "../src/daemon/core/access.ts"
import { createDataSource, deleteDataSource, updateDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { deleteScoped, setResourceEnabled, updateCredential } from "../src/daemon/core/resources.ts"
import { createTrigger, updateTrigger } from "../src/daemon/core/triggers.ts"
import { createSchedule } from "../src/daemon/engine/schedules.ts"
import type { PastRequestDetail, PastRequests, Principal, Snapshot } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { engineWorld, PLAN, say, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

type World = ReturnType<typeof engineWorld>

const search = (w: World, as = w.alice, query: Record<string, string> = {}) =>
  client(w.ctx, as).json<PastRequests>("GET", `/api/approvals?${new URLSearchParams(query)}`)
const open = (w: World, id: string, as = w.alice) => client(w.ctx, as).json<PastRequestDetail>("GET", `/api/approvals/${id}`)

const restrictAndRename = (w: World, id: string) =>
  updateCredential(w.ctx, w.root, id, {
    name: "acquisition-of-acme",
    description: "Signs in to the deal room",
    confidentiality: "PRIVATE",
    acl: [{ kind: "user", id: w.alice.id }],
    targetDomains: [],
    env: [{ key: "DEAL_ROOM_TOKEN", value: "another-secret-value", secret: true }],
  })

test("the name a credential got when it was hidden from a member never reaches that member, also after the credential is deleted", async () => {
  const w = engineWorld([use(["submit_plan", { markdown: PLAN, credentials: ["deploy"] }])])
  const team: Principal[] = [{ kind: "group", id: w.team }]
  const id = envCredential(w.ctx, w.root, `group:${w.team}`, "deploy", ["DEPLOY_TOKEN"], team)
  w.enable("credential", id)
  await w.start({ text: "fix it" })

  restrictAndRename(w, id)
  deleteScoped(w.ctx, w.root, "credential", id)
  const [request] = (await search(w, w.bob)).requests
  const { approval } = await open(w, request!.id, w.bob)
  expect(approval.status).toBe("voided")
  expect(JSON.stringify(approval.record)).not.toMatch(/acquisition-of-acme|deal room|DEAL_ROOM_TOKEN/)
  expect((await search(w, w.bob, { q: "acquisition" })).matching).toBe(0)
})

test("a schedule change request doesn't reveal a credential that was already hidden from a member, also after the credential is deleted", async () => {
  const w = engineWorld()
  const team: Principal[] = [{ kind: "group", id: w.team }]
  const id = envCredential(w.ctx, w.root, `group:${w.team}`, "deploy", ["DEPLOY_TOKEN"], team)
  w.enable("credential", id)
  const schedule = {
    name: "nightly",
    mode: "execution" as const,
    prompt: "Look for new issues.",
    rrule: "FREQ=DAILY",
    dtstart: "2030-01-01T09:00:00",
    tzid: "UTC",
    mcpServerIds: [],
    maxRuntimeMin: 30,
    enabled: true,
  }
  const scheduleId = createSchedule(w.ctx, w.alice, w.teamWs, { ...schedule, credentialIds: [id] })
  restrictAndRename(w, id)
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "credential", id, false)
  w.llm.script.push(use(["request_schedule_update", { schedule: scheduleId, mode: "plan", reason: "It no longer needs access." }]), say("ok"))
  const session = await w.start({ text: "change it" })
  await w.decide(session, { decision: "reject" })

  deleteScoped(w.ctx, w.root, "credential", id)
  const [request] = (await search(w, w.bob)).requests
  expect(JSON.stringify((await open(w, request!.id, w.bob)).approval.record)).not.toMatch(/acquisition-of-acme|deal room|DEAL_ROOM_TOKEN/)
})

test("someone who may no longer see a data source doesn't get its name from what the agent had read before a past request", async () => {
  const w = engineWorld()
  const source = { name: "board-minutes", confidentiality: "PRIVATE" as const, integrity: "CLEAN" as const, sourceConfig: "{}", integrationId: null }
  const { id } = createDataSource(w.ctx, w.root, { ...source, kind: "push", acl: [{ kind: "group", id: w.team }] })
  w.llm.script.push(() => {
    const session = w.ctx.db.get<{ id: string }>("SELECT id FROM sessions WHERE status = 'running'")!
    recordAccess(w.ctx, session.id, { kind: "data_source", ref: id, confidentiality: "PRIVATE", integrity: "CLEAN" })
    return use(["submit_plan", { markdown: PLAN }])
  }, say("ok"))
  const session = await w.start({ text: "fix it" })
  await w.decide(session, { decision: "approve" })
  const { id: request } = (await search(w, w.bob)).requests[0]!
  expect((await open(w, request, w.bob)).approval.record!.read!.accesses).toMatchObject([{ label: "board-minutes" }])

  updateDataSource(w.ctx, w.root, id, { ...source, acl: [{ kind: "user", id: w.alice.id }] })
  const { dataSources } = await client(w.ctx, w.bob).json<Snapshot>("GET", "/api/snapshot")
  expect(dataSources.map((d) => d.id)).not.toContain(id)
  expect(JSON.stringify((await open(w, request, w.bob)).approval.record)).not.toContain("board-minutes")
})

test("the name a data source got when it was hidden from a member before a request never reaches that member, also after the data source is deleted", async () => {
  const w = engineWorld()
  const source = { confidentiality: "PRIVATE" as const, integrity: "CLEAN" as const, sourceConfig: "{}", integrationId: null }
  const { id } = createDataSource(w.ctx, w.root, { ...source, name: "minutes", kind: "push", acl: [{ kind: "group", id: w.team }] })
  w.enable("data_source", id)
  w.llm.script.push(say("I read the minutes."), use(["submit_plan", { markdown: PLAN }]), say("ok"))
  const session = await w.start({ text: "read the minutes" })
  recordAccess(w.ctx, session, { kind: "data_source", ref: id, confidentiality: "PRIVATE", integrity: "CLEAN" })

  updateDataSource(w.ctx, w.root, id, { ...source, name: "acquisition-of-acme", acl: [{ kind: "user", id: w.alice.id }] })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", id, false)
  await w.send(session, "now plan the work")
  await w.decide(session, { decision: "approve" })
  deleteDataSource(w.ctx, w.root, id)
  const [request] = (await search(w, w.bob)).requests
  expect(JSON.stringify((await open(w, request!.id, w.bob)).approval.record)).not.toContain("acquisition-of-acme")
})

test("the name a chat trigger got when it was hidden from a member before a request never reaches that member", async () => {
  const w = engineWorld()
  const integrationId = createIntegration(w.ctx, w.root, {
    name: "slack",
    platform: "slack",
    config: { bot_token: "bot-token", signing_secret: "signing-secret" },
  })
  const trigger = {
    name: "support",
    integrationId,
    externalChannelId: "C0123456789",
    confidentiality: "PRIVATE" as const,
    integrity: "CLEAN" as const,
    triggerMode: "mention" as const,
    acl: [{ kind: "group" as const, id: w.team }],
    workspaceId: w.teamWs,
  }
  const id = createTrigger(w.ctx, w.root, trigger)
  w.llm.script.push(say("I read the message."), use(["submit_plan", { markdown: PLAN }]), say("ok"))
  const session = await w.start({ text: "read the message" })
  recordAccess(w.ctx, session, { kind: "trigger_channel", ref: id, confidentiality: "PRIVATE", integrity: "CLEAN" })

  updateTrigger(w.ctx, w.root, id, { ...trigger, name: "acquisition-of-acme", acl: [{ kind: "user", id: w.alice.id }], workspaceId: null })
  await w.send(session, "now plan the work")
  await w.decide(session, { decision: "approve" })
  expect(JSON.stringify(await client(w.ctx, w.bob).json<Snapshot>("GET", "/api/snapshot"))).not.toContain("acquisition-of-acme")
  const [request] = (await search(w, w.bob)).requests
  expect(JSON.stringify((await open(w, request!.id, w.bob)).approval.record)).not.toContain("acquisition-of-acme")
})
