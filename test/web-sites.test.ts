import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { setResourceEnabled, updateCredential } from "../src/daemon/core/resources.ts"
import { setUserDisabled } from "../src/daemon/core/users.ts"
import type { WebSiteRow } from "../src/daemon/db/rows.ts"
import { readLog, webVmOf } from "../src/daemon/web/sandbox.ts"
import { createSite, deleteSite, getSite, restartSite, setSiteEnabled, stopWebSandbox, updateSite } from "../src/daemon/web/sites.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client, ORIGIN } from "./client.ts"
import { envCredential, notificationsOf, world } from "./helpers.ts"
import { fakeWebVms, freePort, siteInput, until, webContext } from "./web-helpers.ts"

async function setup() {
  const w = world()
  webContext(w.ctx)
  const vms = fakeWebVms(w.ctx)
  return { ...w, vms }
}

const site = (ctx: ReturnType<typeof world>["ctx"], id: string) => getSite(ctx, id)!
const running = (ctx: ReturnType<typeof world>["ctx"], workspaceId: string, siteId: string) => () =>
  webVmOf(ctx, workspaceId)?.sites.get(siteId)?.state === "running"

test("a Workspace Admin hosts an app and it starts in the workspace's web sandbox with PORT and its credentials", async () => {
  const { ctx, alice, teamWs, vms } = await setup()
  const token = envCredential(
    ctx,
    alice,
    `group:${ctx.db.get<{ owner_id: string }>("SELECT owner_id FROM workspaces WHERE id = ?", teamWs)!.owner_id}`,
    "api",
    ["TOKEN"],
  )
  setResourceEnabled(ctx, alice, teamWs, "credential", token, true)
  const id = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort(), { subdomain: "" }), credentialIds: [token], enabled: true })
  await until(running(ctx, teamWs, id), "the app")
  expect(vms).toHaveLength(1)
  expect(vms[0]!.spec).toMatchObject({ kind: "web" })
  expect(site(ctx, id).subdomain).toMatch(/^demo-[a-z0-9]{6}$/)
  const envFile = join(ctx.paths.home, "web-secrets-0", "web", id, "env.json")
  expect(JSON.parse(readFileSync(envFile, "utf8"))).toEqual({ TOKEN: "api-TOKEN-secret-value" })
  expect(statSync(envFile).mode & 0o777).toBe(0o400)
})

test("only a Workspace Admin can host apps, and app settings are checked", async () => {
  const { ctx, alice, bob, teamWs } = await setup()
  const port = await freePort()
  await expect(createSite(ctx, bob, teamWs, { ...siteInput(port), enabled: false })).rejects.toThrow("Only a Workspace Admin")
  await expect(createSite(ctx, alice, teamWs, { ...siteInput(port, { cwd: "../etc" }), enabled: false })).rejects.toThrow("inside the workspace")
  await expect(createSite(ctx, alice, teamWs, { ...siteInput(port, { name: "has space" }), enabled: false })).rejects.toThrow("letters, digits")
  await expect(createSite(ctx, alice, teamWs, { ...siteInput(80), enabled: false })).rejects.toThrow("1024")
  await expect(createSite(ctx, alice, teamWs, { ...siteInput(port, { subdomain: "-bad" }), enabled: false })).rejects.toThrow("lowercase")
  await createSite(ctx, alice, teamWs, { ...siteInput(port), enabled: false })
  await expect(createSite(ctx, alice, teamWs, { ...siteInput(port + 1, { subdomain: "other" }), enabled: false })).rejects.toThrow(
    "already has an app named demo",
  )
  await expect(createSite(ctx, alice, teamWs, { ...siteInput(port, { name: "two", subdomain: "two" }), enabled: false })).rejects.toThrow(
    `already uses port ${port}`,
  )
  await expect(createSite(ctx, alice, teamWs, { ...siteInput(port + 1, { name: "two" }), enabled: false })).rejects.toThrow("address demo is already used")
})

test("an app's full address can have at most 253 characters, also when hortus picks it", async () => {
  const { ctx, alice, teamWs } = await setup()
  const label = "a".repeat(63)
  ctx.config.web.base_domain = `${label}.${label}.${label}.${"b".repeat(51)}`
  const create = (subdomain: string, name = "demo") => createSite(ctx, alice, teamWs, { ...siteInput(5001, { name, subdomain }), enabled: false })
  await expect(create("c".repeat(10))).rejects.toThrow("This app's full address would be 254 characters long")
  await expect(create("")).rejects.toThrow("at most 253. Choose a shorter address.")
  const id = await create("c".repeat(9))
  await expect(updateSite(ctx, alice, id, { ...siteInput(5001, { subdomain: "c".repeat(10) }), enabled: false })).rejects.toThrow("Choose a shorter address.")
  expect(site(ctx, id).subdomain).toBe("c".repeat(9))
})

test("an app's cache mode can be chosen, and stays as it is when a request doesn't name one", async () => {
  const { ctx, alice, teamWs } = await setup()
  ctx.config.console.base_url = ORIGIN
  const api = client(ctx, alice)
  const spec = { ...siteInput(await freePort()), enabled: false }
  const mode = async (id: string) => (await api.json<Snapshot>("GET", "/api/snapshot")).webSites.find((one) => one.id === id)!.cacheMode
  const { id } = await api.json<{ id: string }>("POST", `/api/workspaces/${teamWs}/web-sites`, spec)
  expect(await mode(id)).toBe("static_assets")
  await api.json("PUT", `/api/web-sites/${id}`, { ...spec, cacheMode: "bypass" })
  expect(await mode(id)).toBe("bypass")
  await api.json("PUT", `/api/web-sites/${id}`, { ...spec, command: "other" })
  expect(await mode(id)).toBe("bypass")
  expect(site(ctx, id).command).toBe("other")
  expect((await api("PUT", `/api/web-sites/${id}`, { ...spec, cacheMode: "everything" })).status).toBe(400)
  const more = { ...spec, name: "two", subdomain: "two", port: spec.port + 1, cacheMode: "respect_origin" }
  expect(await mode((await api.json<{ id: string }>("POST", `/api/workspaces/${teamWs}/web-sites`, more)).id)).toBe("respect_origin")
})

test("a workspace can host only a limited number of apps", async () => {
  const { ctx, alice, teamWs } = await setup()
  ctx.config.web.max_sites_per_workspace = 1
  await createSite(ctx, alice, teamWs, { ...siteInput(5001), enabled: false })
  await expect(createSite(ctx, alice, teamWs, { ...siteInput(5002, { name: "b", subdomain: "b" }), enabled: false })).rejects.toThrow("at most 1 web apps")
})

test("turning off the last app stops the web sandbox, and deleting an app forgets its output", async () => {
  const { ctx, alice, teamWs, vms } = await setup()
  const id = await createSite(ctx, alice, teamWs, {
    ...siteInput(await freePort(), { command: `echo hello-from-app; ${siteInput(0).command}` }),
    enabled: true,
  })
  await until(running(ctx, teamWs, id), "the app")
  await until(() => readLog(ctx, id).lines.some((line) => line.text === "hello-from-app"), "the app's output")
  await setSiteEnabled(ctx, alice, id, false)
  await until(() => vms[0]!.destroyed, "the sandbox to stop")
  expect(webVmOf(ctx, teamWs)?.status).toBe("stopped")
  deleteSite(ctx, alice, id)
  expect(readLog(ctx, id).lines).toEqual([])
})

test("changing an app's command restarts it with the new command", async () => {
  const { ctx, alice, teamWs } = await setup()
  const port = await freePort()
  const id = await createSite(ctx, alice, teamWs, { ...siteInput(port), enabled: true })
  await until(running(ctx, teamWs, id), "the app")
  await updateSite(ctx, alice, id, { ...siteInput(port, { command: `echo second-version; ${siteInput(0).command}` }), enabled: true })
  await until(() => readLog(ctx, id).lines.some((line) => line.text === "second-version"), "the new command")
  await until(running(ctx, teamWs, id), "the app to come back")
})

test("an app that keeps crashing is left stopped and Workspace Admins are told", async () => {
  const { ctx, alice, teamWs } = await setup()
  const id = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort(), { command: "echo broken >&2; exit 3" }), enabled: true })
  await until(() => webVmOf(ctx, teamWs)?.sites.get(id)?.state === "crash_loop", "the crash loop", 15_000)
  await until(() => !!ctx.db.get("SELECT 1 FROM notifications WHERE user_id = ? AND event_type = 'web_site_crashed'", alice.id), "the notification")
  expect(readLog(ctx, id).lines.filter((line) => line.text === "broken" && line.stream === "err").length).toBeGreaterThanOrEqual(5)
})

test("secrets in an app's output are hidden", async () => {
  const { ctx, alice, teamWs } = await setup()
  const owner = ctx.db.get<{ owner_id: string }>("SELECT owner_id FROM workspaces WHERE id = ?", teamWs)!.owner_id
  const token = envCredential(ctx, alice, `group:${owner}`, "api", ["TOKEN"])
  setResourceEnabled(ctx, alice, teamWs, "credential", token, true)
  const id = await createSite(ctx, alice, teamWs, {
    ...siteInput(await freePort(), { command: `echo "token is $TOKEN"; ${siteInput(0).command}` }),
    credentialIds: [token],
    enabled: true,
  })
  await until(() => readLog(ctx, id).lines.some((line) => line.text.startsWith("token is")), "the app's output")
  expect(readLog(ctx, id).lines.find((line) => line.text.startsWith("token is"))!.text).toBe("token is [REDACTED:api]")
})

test("turning a credential off in the workspace turns off the apps that use it and restarts the others", async () => {
  const { ctx, alice, teamWs, vms } = await setup()
  const owner = ctx.db.get<{ owner_id: string }>("SELECT owner_id FROM workspaces WHERE id = ?", teamWs)!.owner_id
  const token = envCredential(ctx, alice, `group:${owner}`, "api", ["TOKEN"])
  setResourceEnabled(ctx, alice, teamWs, "credential", token, true)
  const uses = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort()), credentialIds: [token], enabled: true })
  const plain = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort(), { name: "plain", subdomain: "plain" }), enabled: true })
  await until(running(ctx, teamWs, plain), "the plain app")
  setResourceEnabled(ctx, alice, teamWs, "credential", token, false)
  expect(site(ctx, uses)).toMatchObject<Partial<WebSiteRow>>({ enabled: 0, last_error: "credential_revoked" })
  await until(() => vms.length === 2 && vms[0]!.destroyed, "a fresh sandbox")
  await until(running(ctx, teamWs, plain), "the plain app in the fresh sandbox")
  expect(webVmOf(ctx, teamWs)?.sites.has(uses)).toBe(false)
})

test("the web sandbox stops when the workspace owner is disabled", async () => {
  const { ctx, root, alice, aliceWs, vms } = await setup()
  const id = await createSite(ctx, alice, aliceWs, { ...siteInput(await freePort()), enabled: true })
  await until(running(ctx, aliceWs, id), "the app")
  setUserDisabled(ctx, root, alice.id, true)
  await until(() => vms[0]!.destroyed, "the sandbox to stop")
  expect(webVmOf(ctx, aliceWs)).toMatchObject({ status: "stopped", error: "user_disabled" })
})

test("only so many web sandboxes run at once", async () => {
  const { ctx, alice, teamWs, aliceWs } = await setup()
  ctx.config.vm.max_web = 1
  await createSite(ctx, alice, teamWs, { ...siteInput(await freePort()), enabled: true })
  await expect(createSite(ctx, alice, aliceWs, { ...siteInput(await freePort(), { subdomain: "mine" }), enabled: true })).rejects.toThrow("All web sandboxes")
  expect(ctx.db.get("SELECT 1 FROM workspace_web_sites WHERE workspace_id = ?", aliceWs)).toBeUndefined()
})

test("with web hosting off, apps can't be created or turned on but can still be turned off and deleted", async () => {
  const { ctx, alice, teamWs } = await setup()
  const id = await createSite(ctx, alice, teamWs, { ...siteInput(5003), enabled: false })
  ctx.config.web.base_domain = null
  await expect(createSite(ctx, alice, teamWs, { ...siteInput(5004, { name: "b", subdomain: "b" }), enabled: false })).rejects.toThrow(
    "Web hosting is turned off",
  )
  await expect(setSiteEnabled(ctx, alice, id, true)).rejects.toThrow("Web hosting is turned off")
  await setSiteEnabled(ctx, alice, id, false)
  deleteSite(ctx, alice, id)
  expect(getSite(ctx, id)).toBeUndefined()
})

test("changing a credential an app uses restarts the app with the new value", async () => {
  const { ctx, alice, teamWs, team } = await setup()
  const token = envCredential(ctx, alice, `group:${team}`, "api", ["TOKEN"])
  setResourceEnabled(ctx, alice, teamWs, "credential", token, true)
  const id = await createSite(ctx, alice, teamWs, {
    ...siteInput(await freePort(), { command: `echo "len=\${#TOKEN}"; ${siteInput(0).command}` }),
    credentialIds: [token],
    enabled: true,
  })
  await until(() => readLog(ctx, id).lines.some((line) => line.text === "len=22"), "the first start")
  updateCredential(ctx, alice, token, {
    name: "api",
    description: "",
    confidentiality: "PRIVATE",
    acl: [{ kind: "group", id: team }],
    targetDomains: [],
    env: [{ key: "TOKEN", value: "a-much-longer-secret-value-here", secret: true }],
  })
  await until(() => readLog(ctx, id).lines.some((line) => line.text === "len=31"), "the restart with the new value")
})

test("a credential can't gain a variable that another credential of the same app already sets", async () => {
  const { ctx, alice, teamWs, team } = await setup()
  const one = envCredential(ctx, alice, `group:${team}`, "one", ["A"])
  const two = envCredential(ctx, alice, `group:${team}`, "two", ["B"])
  for (const id of [one, two]) setResourceEnabled(ctx, alice, teamWs, "credential", id, true)
  const id = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort()), credentialIds: [one, two], enabled: true })
  const edit = {
    name: "two",
    description: "",
    confidentiality: "PRIVATE" as const,
    acl: [{ kind: "group" as const, id: team }],
    targetDomains: [],
    env: [{ key: "A", value: "x-long-enough-value", secret: true }],
  }
  expect(() => updateCredential(ctx, alice, two, edit)).toThrow("A")
  await setSiteEnabled(ctx, alice, id, false)
  updateCredential(ctx, alice, two, edit)
  await expect(setSiteEnabled(ctx, alice, id, true)).rejects.toThrow("both set A")
  expect(site(ctx, id).enabled).toBe(0)
})

test("editing an app whose web sandbox is stopped saves it without starting the sandbox", async () => {
  const { ctx, alice, teamWs, vms } = await setup()
  const port = await freePort()
  const id = await createSite(ctx, alice, teamWs, { ...siteInput(port), enabled: true })
  await until(running(ctx, teamWs, id), "the app")
  await stopWebSandbox(ctx, alice, teamWs)
  ctx.config.vm.max_web = 0
  await updateSite(ctx, alice, id, { ...siteInput(port, { command: "echo edited" }), enabled: true })
  expect(site(ctx, id).command).toBe("echo edited")
  expect(vms).toHaveLength(1)
  expect(webVmOf(ctx, teamWs)?.status).toBe("stopped")
})

test("a System Admin who isn't a member can see which apps a web sandbox runs and start, restart and stop it", async () => {
  const { ctx, root, alice, teamWs, vms } = await setup()
  const id = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort()), enabled: true })
  await until(running(ctx, teamWs, id), "the app")
  await stopWebSandbox(ctx, root, teamWs)
  expect(webVmOf(ctx, teamWs)).toMatchObject({ status: "stopped", error: "stopped_by_system_admin" })
  expect(notificationsOf(ctx, alice.id)).toContainEqual(expect.objectContaining({ event_type: "web_vm_stopped", workspace_id: teamWs }))

  ctx.config.console.base_url = ORIGIN
  const admin = client(ctx, root)
  expect((await admin("POST", `/api/workspaces/${teamWs}/web-sandbox/start`)).status).toBe(200)
  await until(running(ctx, teamWs, id), "the app after starting again")
  expect(vms).toHaveLength(2)
  const snapshot = await admin.json<Snapshot>("GET", "/api/snapshot")
  expect(snapshot.webSites).toEqual([])
  expect(snapshot.webSandboxes).toEqual([expect.objectContaining({ workspaceId: teamWs, status: "running", apps: [{ name: "demo", visibility: "public" }] })])
  expect(snapshot.workspaces.find((w) => w.id === teamWs)?.publicWebApps).toBe(1)
  expect((await admin("POST", `/api/workspaces/${teamWs}/web-sandbox/reboot`)).status).toBe(200)
  expect(vms).toHaveLength(3)
})

test("restarting an app reports whether it came back up", async () => {
  const { ctx, alice, bob, teamWs } = await setup()
  const port = await freePort()
  const good = await createSite(ctx, alice, teamWs, { ...siteInput(port), enabled: true })
  const bad = await createSite(ctx, alice, teamWs, {
    ...siteInput(await freePort(), { name: "broken", subdomain: "broken", command: "echo broken >&2; exit 1" }),
    enabled: true,
  })
  await until(running(ctx, teamWs, good), "the good app")
  await expect(restartSite(ctx, bob, good)).resolves.toBe("running")
  await expect(restartSite(ctx, bob, bad)).resolves.not.toBe("running")
})
