import { existsSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { eligible, getLabeled, getWorkspace } from "../src/daemon/core/acl.ts"
import { createGroup, deleteGroup, setGroupMember } from "../src/daemon/core/groups.ts"
import { createCredential, createMcpServer, deleteScoped, setResourceEnabled, updateCredential, updateMcpServer } from "../src/daemon/core/resources.ts"
import { setExternalId, setUserDisabled, setUserRole } from "../src/daemon/core/users.ts"
import { createWorkspace, deleteWorkspace, updateWorkspace } from "../src/daemon/core/workspaces.ts"
import type { Principal, Scope } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { addApproval, addGroup, addSession, addUser, envCredential, mcpServer, world, type World } from "./helpers.ts"

const base = { description: "", confidentiality: "PRIVATE" as const, acl: [] as Principal[], targetDomains: [] }
const env = (keys: string[]) => keys.map((key) => ({ key, value: "some-secret-value", secret: true }))

function eligibleOn({ ctx }: World, workspaceId: string, kind: "credential" | "mcp_server", id: string) {
  return eligible(ctx, getWorkspace(ctx, workspaceId)!, kind, getLabeled(ctx, kind, id)!)
}

test("at least one active System Admin always remains", () => {
  const { ctx, root, alice } = world()
  expect(() => setUserRole(ctx, root, root.id, "member")).toThrow(/At least one active System Admin/)
  expect(() => setUserDisabled(ctx, root, root.id, true)).toThrow(/At least one active System Admin/)
  expect(() => setUserRole(ctx, alice, alice.id, "system_admin")).toThrow(/Only a System Admin/)
  setUserRole(ctx, root, alice.id, "system_admin")
  setUserDisabled(ctx, root, root.id, true)
})

test("external IDs map one-to-one per platform", () => {
  const { ctx, root, alice, bob } = world()
  setExternalId(ctx, root, alice.id, "slack", "U123")
  expect(() => setExternalId(ctx, root, bob.id, "slack", "U123")).toThrow(/already linked/)
  setExternalId(ctx, root, alice.id, "slack", "U999")
  setExternalId(ctx, root, bob.id, "slack", "U123")
  setExternalId(ctx, root, bob.id, "slack", null)
  expect(ctx.db.all("SELECT user_id, external_id FROM user_external_ids")).toEqual([{ user_id: alice.id, external_id: "U999" }])
})

test("personal workspaces are self-service up to the limit; group workspaces need a System Admin", () => {
  const { ctx, root, alice, bob, team } = world()
  expect(() => createWorkspace(ctx, alice, { name: "x", ownerKind: "group", ownerId: team })).toThrow(/Only a System Admin/)
  expect(() => createWorkspace(ctx, alice, { name: "x", ownerKind: "user", ownerId: bob.id })).toThrow(/Only a System Admin/)
  expect(() => createWorkspace(ctx, alice, { name: "alice-ws", ownerKind: "user", ownerId: alice.id })).toThrow(/already has a workspace with that name/)
  for (let i = 0; i < 4; i++) createWorkspace(ctx, alice, { name: `extra-${i}`, ownerKind: "user", ownerId: alice.id })
  expect(() => createWorkspace(ctx, alice, { name: "sixth", ownerKind: "user", ownerId: alice.id })).toThrow(/up to 5 personal workspaces/)
  createWorkspace(ctx, root, { name: "sixth", ownerKind: "user", ownerId: alice.id })
  createWorkspace(ctx, bob, { name: "alice-ws", ownerKind: "user", ownerId: bob.id })
})

test("a new workspace gets its directories, default ceilings and a pinned log data source", () => {
  const { ctx, aliceWs } = world()
  const w = getWorkspace(ctx, aliceWs)!
  for (const dir of ["workspace", "uploads", "cache/xdg", "cache/cargo", "cache/gomod", "cache/npm", "cache/pip"])
    expect(existsSync(join(w.fs_path, dir))).toBe(true)
  expect(w).toMatchObject({ quota_mb: 10240, max_daily_usd: 100, daily_usd: 100 })
  const dataSource = ctx.db.get<{ id: string; name: string; confidentiality: string; integrity: string }>(
    "SELECT * FROM data_sources WHERE owner_workspace_id = ?",
    aliceWs,
  )!
  expect(dataSource).toMatchObject({ name: `workspace-logs:${aliceWs}`, confidentiality: "PRIVATE", integrity: "TAINTED" })
  expect(ctx.db.get("SELECT 1 FROM workspace_resources WHERE workspace_id = ? AND resource_id = ?", aliceWs, dataSource.id)).toBeTruthy()
})

test("the workspace-logs data source is pinned to its own workspace", () => {
  const w = world()
  const { ctx, alice, aliceWs, teamWs } = w
  const dataSource = ctx.db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", aliceWs)!
  expect(() => setResourceEnabled(ctx, alice, teamWs, "data_source", dataSource.id, true)).toThrow(/can't be used on this workspace/)
  expect(() => setResourceEnabled(ctx, alice, aliceWs, "data_source", dataSource.id, false)).toThrow(/always available/)
})

test("budget ceilings belong to System Admins; Workspace Admins adjust within them", () => {
  const { ctx, root, alice, bob, teamWs } = world()
  expect(() => updateWorkspace(ctx, alice, teamWs, { maxDailyUsd: 200 })).toThrow(/Only a System Admin/)
  expect(() => updateWorkspace(ctx, alice, teamWs, { egressAllowCidrs: [{ cidr: "10.0.0.0/8" }] })).toThrow(/Only a System Admin/)
  expect(() => updateWorkspace(ctx, bob, teamWs, { dailyUsd: 5 })).toThrow(/Only a Workspace Admin/)
  expect(() => updateWorkspace(ctx, root, teamWs, { alwaysEnableSafetyChecks: true })).toThrow(/Only a Workspace Admin/)
  expect(() => updateWorkspace(ctx, alice, teamWs, { dailyUsd: 101 })).toThrow(/can't exceed/)
  expect(() => updateWorkspace(ctx, alice, teamWs, { dailyUsd: 0 })).toThrow(/greater than zero/)
  expect(() => updateWorkspace(ctx, alice, teamWs, { defaultSessionUsd: 101 })).toThrow(/can't exceed the daily budget/)
  expect(() => updateWorkspace(ctx, root, teamWs, { egressAllowCidrs: [{ cidr: "10.0.0.0/33" }] })).toThrow(/not a CIDR range/)

  updateWorkspace(ctx, alice, teamWs, {
    dailyUsd: 18,
    defaultSessionUsd: 12,
    approvalPolicy: "any_member",
    alwaysEnableSafetyChecks: true,
  })
  updateWorkspace(ctx, root, teamWs, { maxDailyUsd: 10, quotaMb: 2048, egressAllowCidrs: [{ cidr: "10.20.30.0/24", ports: [443, 22, 443] }] })
  expect(getWorkspace(ctx, teamWs)).toMatchObject({
    max_daily_usd: 10,
    daily_usd: 10,
    default_session_usd: 10,
    approval_policy: "any_member",
    always_enable_safety_checks: 1,
    quota_mb: 2048,
    egress_allow_cidrs: '[{"cidr":"10.20.30.0/24","ports":[22,443]}]',
  })
  updateWorkspace(ctx, alice, teamWs, { dailyUsd: 4 })
  expect(getWorkspace(ctx, teamWs)).toMatchObject({ daily_usd: 4, default_session_usd: 4 })
})

test("scope containment decides where credentials and connectors can be used", () => {
  const w = world()
  const { ctx, root, alice, team, teamWs, aliceWs } = w
  const personal = envCredential(ctx, alice, `user:${alice.id}`, "personal")
  const shared = envCredential(ctx, alice, `group:${team}`, "shared")
  const global = envCredential(ctx, root, "global", "global", ["G"], [{ kind: "group", id: team }])
  const everyone = createCredential(ctx, root, { ...base, scope: "global", kind: "env", name: "public", confidentiality: "PUBLIC", env: env(["P"]) })

  expect([personal, shared, global, everyone].map((id) => eligibleOn(w, aliceWs, "credential", id))).toEqual([true, false, true, true])
  expect([personal, shared, global, everyone].map((id) => eligibleOn(w, teamWs, "credential", id))).toEqual([false, true, true, true])
  expect(() => setResourceEnabled(ctx, alice, teamWs, "credential", personal, true)).toThrow(/can't be used on this workspace/)
  setResourceEnabled(ctx, alice, teamWs, "credential", shared, true)
})

test("BLP: a private resource needs every workspace member on its access list", () => {
  const w = world()
  const { ctx, root, alice, bob, teamWs } = w
  const onlyAlice = envCredential(ctx, root, "global", "only-alice", ["A"], [{ kind: "user", id: alice.id }])
  const both = mcpServer(ctx, root, "global", "both", [
    { kind: "user", id: alice.id },
    { kind: "user", id: bob.id },
  ])
  expect(eligibleOn(w, teamWs, "credential", onlyAlice)).toBe(false)
  expect(eligibleOn(w, teamWs, "mcp_server", both)).toBe(true)
})

test("who may create or change credentials follows the live scope", () => {
  const { ctx, root, alice, bob, team } = world()
  const other = addGroup(ctx, "other", [{ user: bob, admin: true }])
  const create = (actor: typeof alice, scope: Scope, extra: object = {}) =>
    createCredential(ctx, actor, { ...base, scope, kind: "env", name: `c${Math.random().toString(36).slice(2)}`, env: env(["K"]), ...extra })

  create(alice, `user:${alice.id}`)
  create(alice, `group:${team}`)
  expect(() => create(bob, `group:${team}`)).toThrow(/permission/)
  expect(() => create(alice, `user:${bob.id}`)).toThrow(/permission/)
  expect(() => create(alice, "global", { acl: [{ kind: "user", id: alice.id }] })).toThrow(/permission/)
  expect(() => create(alice, `user:${alice.id}`, { confidentiality: "PUBLIC" })).toThrow(/Only a System Admin/)
  expect(() => create(alice, `group:${team}`, { acl: [{ kind: "group", id: other }] })).toThrow(/Only a System Admin/)
  expect(() => create(alice, `group:${team}`, { acl: [{ kind: "user", id: alice.id }] })).toThrow(/Only a System Admin/)
  expect(() => create(root, "global")).toThrow(/Choose who can use this/)
  expect(() => create(root, "group:missing")).toThrow(/does not exist/)

  const arbitrary = create(root, `group:${team}`, { acl: [{ kind: "user", id: alice.id }] })
  const patch = { ...base, name: "renamed", env: env(["K"]) }
  expect(() => updateCredential(ctx, alice, arbitrary, patch)).toThrow(/Only a System Admin/)
  expect(() => deleteScoped(ctx, alice, "credential", arbitrary)).toThrow(/Only a System Admin/)

  const created = create(alice, `group:${team}`)
  setGroupMember(ctx, root, team, bob.id, true)
  updateCredential(ctx, bob, created, patch)
  setGroupMember(ctx, root, team, alice.id, false)
  expect(() => updateCredential(ctx, alice, created, patch)).toThrow(/permission/)
  setUserDisabled(ctx, root, bob.id, true)
  expect(() => deleteScoped(ctx, bob, "credential", created)).toThrow(/permission/)
})

test("names and keys are validated when written", () => {
  const { ctx, alice } = world()
  const scope: Scope = `user:${alice.id}`
  const cred = (extra: object) => createCredential(ctx, alice, { ...base, scope, kind: "env", name: "ok", env: env(["K"]), ...extra })
  expect(() => cred({ name: "has space" })).toThrow(/Names use/)
  expect(() => cred({ env: env(["1BAD"]) })).toThrow(/not a valid variable name/)
  expect(() => cred({ env: env(["A", "A"]) })).toThrow(/listed twice/)
  cred({})
  expect(() => cred({})).toThrow(/already exists/)

  const mcp = (extra: object) =>
    createMcpServer(ctx, alice, { ...base, scope, name: "srv", url: "HTTPS://Example.com/Mcp", headers: [], integrity: "TAINTED", ...extra })
  expect(() => mcp({ name: "a__b" })).toThrow(/two underscores/)
  expect(() => mcp({ url: "ftp://example.com" })).toThrow(/http:\/\/ or https:\/\//)
  expect(() => mcp({ url: "https://" })).toThrow(/http:\/\/ or https:\/\//)
  expect(() => mcp({ headers: [{ name: "X-A", value: "a\r\nX-B: b", secret: true }] })).toThrow(/line breaks/)
  expect(() => mcp({ headers: [{ name: " ", value: "v", secret: true }] })).toThrow(/can't be empty/)
  const id = mcp({})
  expect(ctx.db.get<{ url: string }>("SELECT url FROM mcp_servers WHERE id = ?", id)!.url).toBe("https://Example.com/Mcp")
})

test("two enabled resources of a kind can't share a name on one workspace", () => {
  const { ctx, root, alice, team, teamWs } = world()
  const groupOne = envCredential(ctx, alice, `group:${team}`, "gh")
  const globalOne = envCredential(ctx, root, "global", "gh", ["GLOBAL"], [{ kind: "group", id: team }])
  const other = envCredential(ctx, alice, `group:${team}`, "other", ["OTHER"])
  setResourceEnabled(ctx, alice, teamWs, "credential", groupOne, true)
  setResourceEnabled(ctx, alice, teamWs, "credential", other, true)
  expect(() => setResourceEnabled(ctx, alice, teamWs, "credential", globalOne, true)).toThrow(/already has another credential named "gh"/)
  expect(() => updateCredential(ctx, alice, other, { ...base, name: "gh", env: [{ key: "OTHER", value: null, secret: true }] })).toThrow(/already exists/)
  expect(() =>
    updateCredential(ctx, root, globalOne, { ...base, name: "other", acl: [{ kind: "group", id: team }], env: [{ key: "GLOBAL", value: null, secret: true }] }),
  ).not.toThrow()
  expect(() =>
    updateCredential(ctx, root, globalOne, { ...base, name: "x", acl: [{ kind: "group", id: team }], env: [{ key: "GLOBAL", value: null, secret: true }] }),
  ).not.toThrow()
  setResourceEnabled(ctx, alice, teamWs, "credential", globalOne, true)
  expect(() =>
    updateCredential(ctx, root, globalOne, { ...base, name: "gh", acl: [{ kind: "group", id: team }], env: [{ key: "GLOBAL", value: null, secret: true }] }),
  ).toThrow(/already has another credential named "gh"/)

  const tracker = mcpServer(ctx, alice, `group:${team}`, "tracker")
  const tracker2 = mcpServer(ctx, alice, `group:${team}`, "tracker2")
  setResourceEnabled(ctx, alice, teamWs, "mcp_server", tracker, true)
  setResourceEnabled(ctx, alice, teamWs, "mcp_server", tracker2, true)
  const rename = { ...base, name: "tracker", url: "https://mcp.example.com/mcp", headers: [], integrity: "TAINTED" as const }
  expect(() => updateMcpServer(ctx, alice, tracker2, rename)).toThrow(/already exists/)
})

test("editing env keys is rejected when it would collide with credentials mounted together", () => {
  const { ctx, alice, team, teamWs } = world()
  const a = envCredential(ctx, alice, `group:${team}`, "a", ["A"])
  const b = envCredential(ctx, alice, `group:${team}`, "b", ["B"])
  const c = envCredential(ctx, alice, `group:${team}`, "c", ["C"])
  const clash = (id: string, name: string, key: string) => () => updateCredential(ctx, alice, id, { ...base, name, env: env([key]) })
  for (const id of [a, b, c]) setResourceEnabled(ctx, alice, teamWs, "credential", id, true)

  expect(clash(a, "a", "B")).not.toThrow()
  updateCredential(ctx, alice, a, { ...base, name: "a", env: env(["A"]) })

  const running = addSession(ctx, teamWs, { actor: alice, mode: "execution", credentialIds: [a, b] })
  expect(clash(a, "a", "B")).toThrow(/B is also set by "b"/)
  ctx.db.run("UPDATE sessions SET status = 'done' WHERE id = ?", running)
  expect(clash(a, "a", "A")).not.toThrow()

  const planning = addSession(ctx, teamWs, { actor: alice })
  addApproval(ctx, planning, "plan_to_execution", { credentialIds: [a, c] })
  expect(clash(c, "c", "A")).toThrow(/A is also set by "a"/)

  ctx.db.run(
    `INSERT INTO schedules (id, workspace_id, name, mode, prompt, credential_ids, rrule, dtstart, tzid, next_fire_at, created)
     VALUES ('sch', ?, 'nightly', 'execution', 'run', ?, 'FREQ=DAILY', '2026-01-01T00:00', 'UTC', '2026-01-02T00:00:00Z', '')`,
    teamWs,
    JSON.stringify([b, c]),
  )
  expect(clash(b, "b", "C")).toThrow(/C is also set by "c"/)
  ctx.db.run("UPDATE schedules SET enabled = 0")
  expect(clash(b, "b", "C")).not.toThrow()
})

test("a referenced group can't be deleted, and the blockers are named", () => {
  const { ctx, root, alice, team, teamWs } = world()
  const cred = envCredential(ctx, alice, `group:${team}`, "shared")
  const mcp = mcpServer(ctx, alice, `group:${team}`, "tracker")
  try {
    deleteGroup(ctx, root, team)
    expect.unreachable()
  } catch (e) {
    expect(e).toMatchObject({ status: 409 })
    expect((e as { details: { blockers: unknown[] } }).details.blockers).toEqual([
      { kind: "workspace", id: teamWs, name: "team-ws" },
      { kind: "credential", id: cred, name: "shared" },
      { kind: "mcp_server", id: mcp, name: "tracker" },
    ])
  }
  expect(ctx.db.get("SELECT 1 FROM groups WHERE id = ?", team)).toBeTruthy()
})

test("deleting an unreferenced group also removes it from access lists and re-validates", () => {
  const { ctx, root, alice, bob, aliceWs } = world()
  const reviewers = createGroup(ctx, root, "reviewers")
  setGroupMember(ctx, root, reviewers, alice.id, false)
  setGroupMember(ctx, root, reviewers, bob.id, false)
  const cred = envCredential(ctx, root, "global", "review-token", ["R"], [{ kind: "group", id: reviewers }])
  setResourceEnabled(ctx, alice, aliceWs, "credential", cred, true)
  deleteGroup(ctx, root, reviewers)
  expect(ctx.db.all("SELECT * FROM resource_acls WHERE principal_id = ?", reviewers)).toEqual([])
  expect(ctx.db.all("SELECT * FROM group_members WHERE group_id = ?", reviewers)).toEqual([])
  expect(getWorkspace(ctx, aliceWs)).toMatchObject({ config_invalid: 1 })
})

test("deleting a workspace removes its rows, files and blobs but leaves the rest", async () => {
  const { ctx, root, alice, bob, team, teamWs, aliceWs } = world()
  const w = getWorkspace(ctx, teamWs)!
  const cred = envCredential(ctx, alice, `group:${team}`, "shared")
  setResourceEnabled(ctx, alice, teamWs, "credential", cred, true)
  const session = addSession(ctx, teamWs, { actor: alice })
  let killed = 0
  ctx.runtime.sessionVms.set(session, { destroy: () => killed++ })
  const dataSource = ctx.db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", teamWs)!

  await expect(deleteWorkspace(ctx, alice, teamWs)).rejects.toThrow(/Only a System Admin/)
  await expect(deleteWorkspace(ctx, bob, aliceWs)).rejects.toThrow(/not found/)
  await deleteWorkspace(ctx, root, teamWs)

  expect(killed).toBe(1)
  expect(existsSync(w.fs_path)).toBe(false)
  for (const table of ["sessions", "workspace_resources", "data_sources"]) {
    const column = table === "data_sources" ? "owner_workspace_id" : "workspace_id"
    expect(ctx.db.all(`SELECT * FROM ${table} WHERE ${column} = ?`, teamWs)).toEqual([])
  }
  expect(ctx.db.all("SELECT * FROM workspace_resources WHERE resource_id = ?", dataSource.id)).toEqual([])
  expect(ctx.db.get("SELECT 1 FROM credentials WHERE id = ?", cred)).toBeTruthy()
  await deleteWorkspace(ctx, alice, aliceWs)
  expect(ctx.db.all("SELECT * FROM workspaces")).toEqual([])
})

test("deleting a credential cleans up its links and access list", () => {
  const { ctx, alice, team, teamWs } = world()
  const cred = envCredential(ctx, alice, `group:${team}`, "shared")
  setResourceEnabled(ctx, alice, teamWs, "credential", cred, true)
  deleteScoped(ctx, alice, "credential", cred)
  expect(ctx.db.all("SELECT * FROM resource_acls WHERE resource_id = ?", cred)).toEqual([])
  expect(ctx.db.all("SELECT * FROM workspace_resources WHERE resource_id = ?", cred)).toEqual([])
  expect(getWorkspace(ctx, teamWs)).toMatchObject({ config_invalid: 0 })
})

test("a disabled user can't act even with a valid row in hand", () => {
  const { ctx, root, alice } = world()
  setUserDisabled(ctx, root, alice.id, true)
  expect(() => createWorkspace(ctx, alice, { name: "x", ownerKind: "user", ownerId: alice.id })).toThrow(/disabled/)
  const newcomer = addUser(ctx, "newcomer")
  createWorkspace(ctx, newcomer, { name: "x", ownerKind: "user", ownerId: newcomer.id })
})

test("a stored secret can't be revealed by flipping it to non-secret without re-entering the value", async () => {
  const w = world()
  const credential = envCredential(w.ctx, w.alice, `user:${w.alice.id}`, "deploy")
  const server = mcpServer(w.ctx, w.alice, `user:${w.alice.id}`, "tracker")
  const api = client(w.ctx, w.alice)
  const base = { description: "", confidentiality: "PRIVATE", acl: [] }
  expect(
    await status(
      api.json("PUT", `/api/credentials/${credential}`, { ...base, name: "deploy", targetDomains: [], env: [{ key: "TOKEN", value: null, secret: false }] }),
    ),
  ).toBe(400)
  expect(
    await status(
      api.json("PUT", `/api/mcp-servers/${server}`, {
        ...base,
        name: "tracker",
        url: "https://mcp.example.com/mcp",
        integrity: "TAINTED",
        headers: [{ name: "authorization", value: null, secret: false }],
      }),
    ),
  ).toBe(400)
  expect(JSON.stringify(await api.json("GET", "/api/snapshot"))).not.toMatch(/secret-value|super-secret-token/)

  await api.json("PUT", `/api/credentials/${credential}`, {
    ...base,
    name: "deploy",
    targetDomains: [],
    env: [{ key: "TOKEN", value: "now-public", secret: false }],
  })
  await api.json("PUT", `/api/credentials/${credential}`, { ...base, name: "deploy", targetDomains: [], env: [{ key: "TOKEN", value: null, secret: true }] })
  expect(JSON.stringify(await api.json("GET", "/api/snapshot"))).not.toContain("now-public")
})

test("egress rules can't open port 53", async () => {
  const w = world()
  expect(
    await status(client(w.ctx, w.root).json("PATCH", `/api/workspaces/${w.teamWs}`, { egressAllowCidrs: [{ cidr: "10.0.0.0/8", ports: [53, 443] }] })),
  ).toBe(400)
})

test("pointing an MCP server at another origin requires re-entering its secret headers", async () => {
  const { ctx, alice } = world()
  const api = client(ctx, alice)
  const body = { scope: `user:${alice.id}`, name: "tracker", confidentiality: "PRIVATE" }
  const { id } = await api.json("POST", "/api/mcp-servers", {
    ...body,
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "Authorization", value: "Bearer hidden", secret: true }],
  })
  const res = await api("PUT", `/api/mcp-servers/${id}`, {
    ...body,
    url: "https://attacker.example/mcp",
    headers: [{ name: "Authorization", value: null, secret: true }],
  })
  expect(res.status).toBe(400)
})
