import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { createConsoleSession } from "../src/daemon/core/auth.ts"
import { deleteGroup, removeGroupMember, setGroupMember } from "../src/daemon/core/groups.ts"
import { emit } from "../src/daemon/core/notify.ts"
import { deleteScoped, setResourceEnabled, updateCredential, updateMcpServer } from "../src/daemon/core/resources.ts"
import { revalidate } from "../src/daemon/core/revalidate.ts"
import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import { setUserDisabled, setUserRole } from "../src/daemon/core/users.ts"
import { createWorkspace } from "../src/daemon/core/workspaces.ts"
import type { LoginVm, Stream } from "../src/daemon/runtime.ts"
import type { Scope } from "../src/shared/model.ts"
import { addApproval, addGroup, addSession, addUser, approvalOf, envCredential, mcpServer, notificationsOf, sessionOf, workspaceOf, world } from "./helpers.ts"

function trackVm(ctx: Ctx, sessionId: string) {
  const state = { vmDestroyed: false, mcpClosed: false }
  ctx.runtime.sessionVms.set(sessionId, { destroy: () => (state.vmDestroyed = true) })
  ctx.runtime.sessionMcp.set(sessionId, { close: () => (state.mcpClosed = true) })
  return state
}

function loginVm(ctx: Ctx, startedByUserId: string, target: { scope: Scope; workspaceId?: string; credentialId?: string }) {
  const state = { destroyed: false }
  const vm: LoginVm = {
    id: `login-${ctx.runtime.loginVms.size}`,
    startedByUserId,
    targetScope: target.scope,
    workspaceId: target.workspaceId ?? null,
    targetCredentialId: target.credentialId ?? null,
    expiresAt: Date.now() + 60_000,
    guest: null,
    ticket: null,
    viewer: null,
    destroy: () => (state.destroyed = true),
  }
  ctx.runtime.loginVms.set(vm.id, vm)
  return state
}

function stream(ctx: Ctx, userId: string) {
  const state = { closed: false }
  const entry: Stream = { userId, sessionHash: "", send: () => {}, close: () => (state.closed = true) }
  ctx.runtime.streams.add(entry)
  return state
}

function toolEvents(ctx: Ctx, sessionId: string) {
  return ctx.db
    .all<{ kind: string; payload: string }>("SELECT kind, payload FROM session_events WHERE session_id = ? AND kind = 'tool_result' ORDER BY seq", sessionId)
    .map((e) => JSON.parse(e.payload) as { callId: string; output: string; synthetic: boolean })
}

function teamWithCredential() {
  const w = world()
  const { ctx, alice, team, teamWs } = w
  const cred = envCredential(ctx, alice, `group:${team}`, "deploy")
  const mcp = mcpServer(ctx, alice, `group:${team}`, "tracker")
  setResourceEnabled(ctx, alice, teamWs, "credential", cred, true)
  setResourceEnabled(ctx, alice, teamWs, "mcp_server", mcp, true)
  return { ...w, cred, mcp }
}

test("turning a credential off aborts every Execution session using it and tells the admins and the driver", () => {
  const { ctx, alice, bob, teamWs, cred } = teamWithCredential()
  const running = addSession(ctx, teamWs, { actor: bob, mode: "execution", credentialIds: [cred] })
  const waiting = addSession(ctx, teamWs, { actor: bob, mode: "execution", status: "waiting", credentialIds: [cred] })
  const unrelated = addSession(ctx, teamWs, { actor: bob, mode: "execution" })
  const approval = addApproval(ctx, running, "rollback_to_plan", { reason: "r" }, bob)
  appendEvent(ctx, { id: running, mode: "execution" }, "tool_call", { callId: "c1", name: "request_plan_rollback", args: {} })
  const vm = trackVm(ctx, running)

  setResourceEnabled(ctx, alice, teamWs, "credential", cred, false)

  expect(sessionOf(ctx, running)).toMatchObject({ status: "aborted", error: "credential_revoked" })
  expect(sessionOf(ctx, waiting)).toMatchObject({ status: "aborted", error: "credential_revoked" })
  expect(sessionOf(ctx, unrelated)).toMatchObject({ status: "running" })
  expect(approvalOf(ctx, approval).status).toBe("voided")
  expect(vm).toEqual({ vmDestroyed: true, mcpClosed: true })
  expect(toolEvents(ctx, running)).toMatchObject([{ callId: "c1", output: "interrupted", synthetic: true }])
  expect(notificationsOf(ctx, alice.id).map((n) => n.event_type)).toEqual(["credential_revoked", "credential_revoked"])
  expect(notificationsOf(ctx, bob.id).map((n) => n.event_type)).toEqual(["credential_revoked", "credential_revoked"])
  expect(ctx.db.get<{ body: string }>("SELECT body FROM data_source_documents WHERE doc_id = ?", running)!.body).toContain(
    "Status: aborted, because a credential it used was removed or is no longer allowed",
  )
})

test("deleting a connector aborts sessions with resource_revoked", () => {
  const { ctx, alice, teamWs, mcp } = teamWithCredential()
  const session = addSession(ctx, teamWs, { actor: alice, mode: "execution", mcpServerIds: [mcp] })
  deleteScoped(ctx, alice, "mcp_server", mcp)
  expect(sessionOf(ctx, session)).toMatchObject({ status: "aborted", error: "resource_revoked" })
  expect(notificationsOf(ctx, alice.id).map((n) => n.event_type)).toEqual(["resource_revoked"])
})

test("a pending plan that asks for a revoked credential is voided and its session aborted", () => {
  const { ctx, alice, teamWs, cred } = teamWithCredential()
  const session = addSession(ctx, teamWs, { actor: alice })
  const approval = addApproval(ctx, session, "plan_to_execution", { planMd: "# Plan", credentialIds: [cred], mcpServerIds: [] })
  setResourceEnabled(ctx, alice, teamWs, "credential", cred, false)
  expect(approvalOf(ctx, approval).status).toBe("voided")
  expect(sessionOf(ctx, session)).toMatchObject({ status: "aborted", error: "credential_revoked" })
})

test("a voided mid-session request returns the session to waiting with a synthetic tool result", () => {
  const { ctx, alice, teamWs, mcp } = teamWithCredential()
  const session = addSession(ctx, teamWs, { actor: alice, mode: "execution" })
  ctx.db.run("UPDATE sessions SET classifier_consecutive_denies = 2 WHERE id = ?", session)
  appendEvent(ctx, { id: session, mode: "execution" }, "tool_call", { callId: "c7", name: "request_mcp_server", args: { name: "tracker" } })
  const approval = addApproval(ctx, session, "add_mcp_server", { mcpServerId: mcp, reason: "need it" }, alice)
  setResourceEnabled(ctx, alice, teamWs, "mcp_server", mcp, false)
  expect(approvalOf(ctx, approval).status).toBe("voided")
  expect(sessionOf(ctx, session)).toMatchObject({ status: "waiting", error: null, classifier_consecutive_denies: 0 })
  expect(toolEvents(ctx, session)).toMatchObject([{ callId: "c7", output: "voided", synthetic: true }])
})

test("shrinking an access list marks the workspace invalid, notifies its admins once, and heals when fixed", () => {
  const { ctx, root, alice, bob, teamWs } = world()
  const both = [
    { kind: "user" as const, id: alice.id },
    { kind: "user" as const, id: bob.id },
  ]
  const cred = envCredential(ctx, root, "global", "ops", ["OPS"], both)
  setResourceEnabled(ctx, alice, teamWs, "credential", cred, true)
  const session = addSession(ctx, teamWs, { actor: bob, mode: "execution", credentialIds: [cred] })
  const patch = { name: "ops", description: "", confidentiality: "PRIVATE" as const, targetDomains: [], env: [{ key: "OPS", value: null, secret: true }] }

  updateCredential(ctx, root, cred, { ...patch, acl: [both[0]!] })
  expect(workspaceOf(ctx, teamWs)).toMatchObject({
    config_invalid: 1,
    config_invalid_reason: 'Credential "ops" is no longer available to every member of this workspace.',
  })
  expect(sessionOf(ctx, session)).toMatchObject({ status: "aborted", error: "credential_revoked" })
  revalidate(ctx)
  expect(notificationsOf(ctx, alice.id).map((n) => n.event_type)).toEqual(["workspace_config_invalid", "credential_revoked"])
  expect(notificationsOf(ctx, bob.id).map((n) => n.event_type)).toEqual(["credential_revoked"])

  updateCredential(ctx, root, cred, { ...patch, acl: both })
  expect(workspaceOf(ctx, teamWs)).toMatchObject({ config_invalid: 0, config_invalid_reason: null })
})

test("a new group member can make a private resource ineligible", () => {
  const { ctx, root, alice, bob, carol, team, teamWs } = world()
  const cred = envCredential(
    ctx,
    root,
    "global",
    "ops",
    ["OPS"],
    [
      { kind: "user", id: alice.id },
      { kind: "user", id: bob.id },
    ],
  )
  setResourceEnabled(ctx, alice, teamWs, "credential", cred, true)
  setGroupMember(ctx, root, team, carol.id, false)
  expect(workspaceOf(ctx, teamWs).config_invalid).toBe(1)
})

test("removing a member from a group referenced by an access list re-validates other workspaces", () => {
  const { ctx, root, alice, bob, team } = world()
  const bobWs = createWorkspace(ctx, bob, { name: "bob-ws", ownerKind: "user", ownerId: bob.id })
  const cred = envCredential(ctx, root, "global", "team-wide", ["T"], [{ kind: "group", id: team }])
  setResourceEnabled(ctx, bob, bobWs, "credential", cred, true)
  const session = addSession(ctx, bobWs, { actor: bob, mode: "execution", credentialIds: [cred] })
  removeGroupMember(ctx, root, team, bob.id)
  expect(workspaceOf(ctx, bobWs).config_invalid).toBe(1)
  expect(sessionOf(ctx, session)).toMatchObject({ status: "aborted", error: "credential_revoked" })
  expect(alice).toBeTruthy()
})

test("a schedule whose credential is turned off is switched off, and the workspace stays usable", () => {
  const { ctx, alice, teamWs, cred } = teamWithCredential()
  ctx.db.run(
    `INSERT INTO schedules (id, workspace_id, name, mode, prompt, credential_ids, rrule, dtstart, tzid, next_fire_at, created)
     VALUES ('sch', ?, 'nightly', 'execution', 'run', ?, 'FREQ=DAILY', '2026-01-01T00:00', 'UTC', '2026-01-02T00:00:00Z', '')`,
    teamWs,
    JSON.stringify([cred]),
  )
  setResourceEnabled(ctx, alice, teamWs, "credential", cred, false)
  expect(ctx.db.get("SELECT enabled, revision, last_error FROM schedules WHERE id = 'sch'")).toEqual({
    enabled: 0,
    revision: 2,
    last_error: "credential_revoked",
  })
  expect(workspaceOf(ctx, teamWs)).toMatchObject({ config_invalid: 0, config_invalid_reason: null })
  expect(ctx.db.all("SELECT event_type, console_url FROM notifications WHERE user_id = ?", alice.id)).toContainEqual({
    event_type: "credential_revoked",
    console_url: expect.stringContaining(`/w/${teamWs}/schedules`),
  })
})

test("disabling a user signs them out and stops everything they were driving", () => {
  const { ctx, root, alice, bob, team, teamWs, aliceWs } = world()
  const second = addGroup(ctx, "second", [{ user: alice, admin: true }])
  const secondWs = createWorkspace(ctx, root, { name: "second-ws", ownerKind: "group", ownerId: second })
  createConsoleSession(ctx, alice.id, { address: "a", device: "d" })

  const personalWaiting = addSession(ctx, aliceWs, { actor: alice, status: "waiting" })
  const personalScheduled = addSession(ctx, aliceWs, { scheduled: true })
  const groupRunning = addSession(ctx, teamWs, { actor: alice, mode: "execution" })
  const groupQueued = addSession(ctx, teamWs, { actor: alice, status: "queued" })
  const groupWaiting = addSession(ctx, teamWs, { actor: alice, mode: "execution", status: "waiting" })
  const groupPlanPending = addSession(ctx, teamWs, { actor: alice })
  const planApproval = addApproval(ctx, groupPlanPending, "plan_to_execution", { planMd: "p" })
  const bobsSession = addSession(ctx, teamWs, { actor: bob, mode: "execution" })
  const bobsApproval = addApproval(ctx, bobsSession, "classifier_override", { callId: "c1" }, alice)
  appendEvent(ctx, { id: bobsSession, mode: "execution" }, "tool_call", { callId: "c1", name: "Bash", args: {} })
  const bobsRunning = addSession(ctx, teamWs, { actor: bob, mode: "execution" })
  const groupScheduled = addSession(ctx, teamWs, { scheduled: true })
  const orphanScheduled = addSession(ctx, secondWs, { scheduled: true })
  const waitingVm = trackVm(ctx, groupWaiting)
  const runningVm = trackVm(ctx, groupRunning)
  const anyLogin = loginVm(ctx, alice.id, { scope: `user:${alice.id}` })
  const bobLogin = loginVm(ctx, bob.id, { scope: `user:${bob.id}` })
  const sse = stream(ctx, alice.id)

  setUserDisabled(ctx, root, alice.id, true)

  expect(ctx.db.all("SELECT * FROM console_sessions WHERE user_id = ?", alice.id)).toEqual([])
  expect(sse.closed).toBe(true)
  expect([anyLogin.destroyed, bobLogin.destroyed]).toEqual([true, false])
  expect(sessionOf(ctx, personalWaiting)).toMatchObject({ status: "aborted", error: "user_disabled" })
  expect(sessionOf(ctx, personalScheduled)).toMatchObject({ status: "aborted", error: "user_disabled" })
  expect(sessionOf(ctx, groupRunning)).toMatchObject({ status: "aborted", error: "user_disabled" })
  expect(sessionOf(ctx, groupQueued)).toMatchObject({ status: "aborted", error: "user_disabled" })
  expect(runningVm).toEqual({ vmDestroyed: true, mcpClosed: true })
  expect(sessionOf(ctx, groupWaiting)).toMatchObject({ status: "waiting", error: null })
  expect(waitingVm).toEqual({ vmDestroyed: true, mcpClosed: true })
  expect(approvalOf(ctx, planApproval).status).toBe("voided")
  expect(sessionOf(ctx, groupPlanPending)).toMatchObject({ status: "aborted", error: "user_disabled" })
  expect(approvalOf(ctx, bobsApproval).status).toBe("voided")
  expect(sessionOf(ctx, bobsSession)).toMatchObject({ status: "waiting" })
  expect(toolEvents(ctx, bobsSession)).toMatchObject([{ callId: "c1", output: "voided" }])
  expect(sessionOf(ctx, bobsRunning)).toMatchObject({ status: "running" })
  expect(sessionOf(ctx, groupScheduled)).toMatchObject({ status: "aborted", error: "schedule_unauthorized" })
  expect(sessionOf(ctx, orphanScheduled)).toMatchObject({ status: "aborted", error: "schedule_unauthorized" })
  expect(team).toBeTruthy()
})

test("removing a group member cuts their access to that group's workspaces only", () => {
  const { ctx, root, alice, bob, team, teamWs } = world()
  setGroupMember(ctx, root, team, bob.id, true)
  const bobWs = createWorkspace(ctx, bob, { name: "bob-ws", ownerKind: "user", ownerId: bob.id })
  const running = addSession(ctx, teamWs, { actor: bob, mode: "execution" })
  const waiting = addSession(ctx, teamWs, { actor: bob, mode: "execution", status: "waiting" })
  const personal = addSession(ctx, bobWs, { actor: bob })
  const alices = addSession(ctx, teamWs, { actor: alice })
  const requested = addApproval(ctx, alices, "add_credential", { credentialId: "x", reason: "r" }, bob)
  const scheduled = addSession(ctx, teamWs, { scheduled: true })
  const waitingVm = trackVm(ctx, waiting)
  emit(ctx, "turn_completed", { workspaceId: teamWs, sessionId: waiting })
  emit(ctx, "turn_completed", { workspaceId: bobWs, sessionId: personal })
  const logins = [
    loginVm(ctx, bob.id, { scope: `group:${team}` }),
    loginVm(ctx, bob.id, { scope: "global", workspaceId: teamWs }),
    loginVm(ctx, bob.id, { scope: `user:${bob.id}`, workspaceId: bobWs }),
    loginVm(ctx, alice.id, { scope: `group:${team}` }),
  ]

  removeGroupMember(ctx, root, team, bob.id)

  expect(sessionOf(ctx, running)).toMatchObject({ status: "aborted", error: "access_revoked" })
  expect(sessionOf(ctx, waiting)).toMatchObject({ status: "waiting" })
  expect(waitingVm).toEqual({ vmDestroyed: true, mcpClosed: true })
  expect(sessionOf(ctx, personal)).toMatchObject({ status: "running" })
  expect(approvalOf(ctx, requested).status).toBe("voided")
  expect(sessionOf(ctx, alices)).toMatchObject({ status: "waiting" })
  expect(sessionOf(ctx, scheduled)).toMatchObject({ status: "running" })
  expect(notificationsOf(ctx, bob.id).map((n) => n.workspace_id)).toEqual([bobWs])
  expect(logins.map((l) => l.destroyed)).toEqual([true, true, false, false])
})

test("losing the last active group admin aborts scheduled runs", () => {
  const { ctx, root, alice, bob, team, teamWs } = world()
  const scheduled = addSession(ctx, teamWs, { scheduled: true })
  const pendingPlan = addApproval(ctx, scheduled, "plan_to_execution", { planMd: "p" })
  const interactive = addSession(ctx, teamWs, { actor: bob })
  const login = loginVm(ctx, alice.id, { scope: `group:${team}` })
  const personalLogin = loginVm(ctx, alice.id, { scope: `user:${alice.id}` })

  setGroupMember(ctx, root, team, alice.id, false)

  expect(sessionOf(ctx, scheduled)).toMatchObject({ status: "aborted", error: "schedule_unauthorized" })
  expect(approvalOf(ctx, pendingPlan).status).toBe("voided")
  expect(sessionOf(ctx, interactive)).toMatchObject({ status: "running" })
  expect([login.destroyed, personalLogin.destroyed]).toEqual([true, false])
  expect(getSession(ctx, scheduled)!.closed).not.toBeNull()
})

test("removing the last admin from the group aborts scheduled runs too", () => {
  const { ctx, root, alice, team, teamWs } = world()
  const scheduled = addSession(ctx, teamWs, { scheduled: true })
  removeGroupMember(ctx, root, team, alice.id)
  expect(sessionOf(ctx, scheduled)).toMatchObject({ status: "aborted", error: "schedule_unauthorized" })
})

test("narrowing a connector's access list aborts the sessions that were using it", () => {
  const { ctx, root, alice, carol, team, teamWs, mcp } = teamWithCredential()
  const session = addSession(ctx, teamWs, { actor: alice, mode: "execution", mcpServerIds: [mcp] })
  updateMcpServer(ctx, root, mcp, {
    name: "tracker",
    description: "",
    confidentiality: "PRIVATE",
    acl: [{ kind: "user", id: carol.id }],
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "Authorization", value: null, secret: true }],
    integrity: "TAINTED",
  })
  expect(sessionOf(ctx, session)).toMatchObject({ status: "aborted", error: "resource_revoked" })
  expect(workspaceOf(ctx, teamWs).config_invalid).toBe(1)
  expect(team).toBeTruthy()
})

test("deleting a group destroys the sign-in browsers that were capturing for it", () => {
  const { ctx, root, alice } = world()
  const spare = addGroup(ctx, "spare", [{ user: alice, admin: true }])
  const doomed = loginVm(ctx, alice.id, { scope: `group:${spare}` })
  const kept = loginVm(ctx, alice.id, { scope: `user:${alice.id}` })
  deleteGroup(ctx, root, spare)
  expect([doomed.destroyed, kept.destroyed]).toEqual([true, false])
})

test("a second admin keeps scheduled runs alive", () => {
  const { ctx, root, alice, bob, team, teamWs } = world()
  setGroupMember(ctx, root, team, bob.id, true)
  const scheduled = addSession(ctx, teamWs, { scheduled: true })
  setGroupMember(ctx, root, team, alice.id, false)
  expect(sessionOf(ctx, scheduled)).toMatchObject({ status: "running" })
  setUserDisabled(ctx, root, bob.id, true)
  expect(sessionOf(ctx, scheduled)).toMatchObject({ status: "aborted", error: "schedule_unauthorized" })
})

test("demoting a System Admin destroys every sign-in browser they started", () => {
  const { ctx, root, team } = world()
  const second = addUser(ctx, "second-admin", "system_admin")
  const logins = [loginVm(ctx, second.id, { scope: "global" }), loginVm(ctx, second.id, { scope: `group:${team}` }), loginVm(ctx, root.id, { scope: "global" })]
  setUserRole(ctx, root, second.id, "member")
  expect(logins.map((l) => l.destroyed)).toEqual([true, true, false])
})

test("notifications reach only active people who can still see the workspace", () => {
  const { ctx, root, alice, bob, carol, team, teamWs } = world()
  setGroupMember(ctx, root, team, carol.id, true)
  setUserDisabled(ctx, root, carol.id, true)
  const session = addSession(ctx, teamWs, { actor: bob })
  emit(ctx, "plan_approval_needed", { workspaceId: teamWs, sessionId: session })
  emit(ctx, "turn_completed", { workspaceId: teamWs, sessionId: session })
  emit(ctx, "schedule_approval_needed", { workspaceId: teamWs, sessionId: session })
  expect(notificationsOf(ctx, alice.id).map((n) => n.event_type)).toEqual(["plan_approval_needed", "schedule_approval_needed"])
  expect(notificationsOf(ctx, bob.id).map((n) => n.event_type)).toEqual(["plan_approval_needed", "turn_completed"])
  expect(notificationsOf(ctx, carol.id)).toEqual([])

  ctx.db.run("UPDATE workspaces SET approval_policy = 'any_member' WHERE id = ?", teamWs)
  const stranger = addSession(ctx, teamWs, { actor: root })
  emit(ctx, "classifier_halted", { workspaceId: teamWs, sessionId: stranger })
  expect(notificationsOf(ctx, root.id)).toEqual([])
  expect(notificationsOf(ctx, bob.id).map((n) => n.event_type)).toContain("classifier_halted")
})
