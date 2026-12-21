import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createCredential, deleteScoped, setResourceEnabled } from "../src/daemon/core/resources.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { json } from "../src/daemon/db/index.ts"
import type { ApprovalRow, ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, getSchedule, tickSchedules, updateSchedule, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { approvalViewer } from "../src/daemon/engine/views.ts"
import { CAPABILITIES } from "../src/daemon/relay/messages.ts"
import { applyReply, buildRoutes } from "../src/daemon/relay/routes.ts"
import { beginEnrollment, completeEnrollment } from "../src/daemon/relay/store.ts"
import { createService, deleteService, getService, setServiceEnabled, updateService, voidServiceApprovals } from "../src/daemon/services/services.ts"
import { createSite, deleteSite, getSite, setSiteEnabled, siteSettings, updateSite, voidWebApprovals } from "../src/daemon/web/sites.ts"
import type { ApprovalPayload } from "../src/shared/model.ts"
import { client, ORIGIN } from "./client.ts"
import { engineWorld, say, toolNames, use } from "./engine-helpers.ts"
import { addSession, addWebSite, envCredential } from "./helpers.ts"
import { fakeServiceVms, newVolume, serviceContext, serviceInput, serviceUp } from "./service-helpers.ts"
import { fakeWebVms, freePort, hostedSite, siteInput, until, webContext } from "./web-helpers.ts"

function setup() {
  const w = engineWorld()
  webContext(w.ctx, ORIGIN)
  serviceContext(w.ctx)
  const sessionBoot = w.ctx.bootVm
  fakeWebVms(w.ctx)
  const webBoot = w.ctx.bootVm
  w.ctx.bootVm = sessionBoot
  const serviceVms = fakeServiceVms(w.ctx)
  const serviceBoot = w.ctx.bootVm
  w.ctx.bootVm = (spec) => (spec.kind === "web" ? webBoot(spec) : spec.kind === "service" ? serviceBoot(spec) : sessionBoot(spec))
  const ask = async (tool: string, args: object, ...then: ReturnType<typeof say>[]) => {
    w.llm.script.push(use([tool, { reason: "as asked", ...args }]), ...then)
    const session = await w.start({ text: "please change it" }, w.bob)
    return { session, payload: json<ApprovalPayload>(w.pending(session)?.payload ?? "{}") }
  }
  const answer = async (session: string) => (await w.events(session)).filter((e) => e.kind === "tool_result").at(-1) as { output: string; isError?: boolean }
  const approve = async (session: string, body: object = {}) => {
    w.llm.script.push(say("done"))
    await w.decide(session, { decision: "approve", ...body })
    return JSON.parse((await answer(session)).output)
  }
  const refusal = async (tool: string, args: object) => {
    const { session } = await ask(tool, args, say("I could not ask."))
    expect(w.pending(session)).toBeUndefined()
    const { output, isError } = await answer(session)
    expect(isError, output).toBe(true)
    return output
  }
  const secret = (name: string, keys?: string[]) => {
    const id = envCredential(w.ctx, w.alice, `group:${w.team}`, name, keys)
    w.enable("credential", id)
    return id
  }
  const reviewed = () => JSON.stringify(w.llm.safety.at(-1)!.messages)
  const site = async (overrides = {}) => hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort(), { visibility: "private", ...overrides }))
  const service = async (overrides = {}) => {
    const input = { ...serviceInput(overrides), enabled: true }
    const id = (await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/services`, input)).id
    await serviceUp(w.ctx, w.teamWs, id)
    return id
  }
  return { ...w, serviceVms, ask, answer, approve, refusal, secret, reviewed, site, service }
}

const DAILY: ScheduleInput = {
  name: "nightly",
  prompt: "Summarise yesterday's commits.",
  mode: "plan",
  credentialIds: [],
  mcpServerIds: [],
  rrule: "FREQ=DAILY",
  dtstart: "2026-01-01T09:00:00",
  tzid: "UTC",
  maxRuntimeMin: 20,
  enabled: true,
}
const HEALTH: ScheduleInput = {
  ...DAILY,
  name: "health",
  mode: "script",
  prompt: "",
  checkKind: "http",
  checkConfig: { url: "http://151.101.1.1/health" },
  triggerAfterFailures: 3,
}

test("the tools that ask for a change are offered in Plan and Execution, but not to scheduled runs or when the feature is off", async () => {
  const w = setup()
  w.llm.script.push(say("ok"), say("ok"), say("ok"))
  const all = ["request_web_site_update", "request_service_update", "request_schedule_update"]
  await w.start({ text: "hi" })
  await w.start({ text: "hi", entryMode: "direct_execution" })
  for (const call of w.llm.calls) expect(toolNames(call)).toEqual(expect.arrayContaining(all))
  w.ctx.config.web.base_domain = ""
  w.ctx.config.services.enabled = false
  await w.start({ text: "hi" })
  expect(toolNames(w.llm.calls.at(-1)!).filter((name) => all.includes(name))).toEqual(["request_schedule_update"])
})

test("a member's agent asks to change an app; the review sees each setting before and after, and a Workspace Admin's approval applies it", async () => {
  const w = setup()
  const id = await w.site()
  const key = w.secret("weather-key", ["WEATHER_KEY"])
  const { session, payload } = await w.ask("request_web_site_update", {
    site: "demo",
    credentials: ["weather-key"],
    visibility: "public",
    reason: "It shows the forecast.",
  })
  expect(w.pending(session)!.kind).toBe("web_site_update")
  expect(payload).toMatchObject({
    reason: "It shows the forecast.",
    site: { visibility: "public", credentialIds: [key], target: { id, before: { visibility: "private" } } },
  })
  const review = w.reviewed()
  for (const part of ["web-app-change", "resulting_settings", "can_reach_internal_network", "weather-key"]) expect(review).toContain(part)
  expect(review).toMatch(/visibility[^}]*private[^}]*public/)
  expect(review).not.toContain("It shows the forecast.")

  const decide = client(w.ctx, w.bob)
  const refused = await decide("POST", `/api/approvals/${w.pending(session)!.id}/decide`, { decision: "approve" })
  expect(refused.status).toBe(403)
  expect(await refused.json()).toMatchObject({ error: { message: expect.stringContaining("a change to a web app") } })

  const result = await w.approve(session)
  expect(result).toMatchObject({ id, name: "demo", visibility: "public", credentials: ["weather-key"], enabled: true, status: "starting" })
  expect(result.changed_fields.toSorted()).toEqual(["credentials", "visibility"])
  expect(result).not.toHaveProperty("admin_edited")
  expect(getSite(w.ctx, id)).toMatchObject({ visibility: "public", revision: 2, last_error: null })
})

test("a change to an app that would do nothing, clash with another app or name no app is refused before anyone is asked", async () => {
  const w = setup()
  await w.site()
  const taken = await freePort()
  await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(taken, { name: "other", subdomain: "other" }))
  const refusal = (args: object) => w.refusal("request_web_site_update", { site: "demo", ...args })
  expect(await refusal({ visibility: "private" })).toContain("already has these settings")
  expect(await refusal({ name: "other" })).toContain("already has an app named other")
  expect(await refusal({ port: taken })).toContain("already uses port")
  expect(await refusal({ subdomain: "other" })).toContain("already used")
  expect(await refusal({ site: "nope", port: 4000 })).toContain("nope")
  expect(await refusal({ credentials: ["[revoked]"] })).toContain("no credential named")
  expect(await refusal({ name: null })).toContain("Invalid arguments")
  expect(await refusal({ port: 4000, reason: "  " })).toContain("non-blank")
})

test("the approver can edit every setting of a change, and what they changed is reported to the agent and in the record", async () => {
  const w = setup()
  const id = await w.site()
  const extra = w.secret("extra", ["EXTRA"])
  const { session } = await w.ask("request_web_site_update", { site: id, visibility: "public" })
  const result = await w.approve(session, { site: { ...siteSettings(getSite(w.ctx, id)!), cwd: ".", name: "renamed", credentialIds: [extra] } })
  expect(result).toMatchObject({ name: "renamed", visibility: "private", credentials: ["extra"], admin_edited: true })
  expect(result.changed_fields.toSorted()).toEqual(["credentials", "name"])
  const approval = w.ctx.db.get<{ record: string }>("SELECT record FROM approvals")!
  const { edits, site } = JSON.parse(approval.record)
  expect(edits.site.toSorted()).toEqual(["credentialIds", "name", "visibility"])
  expect(site).toMatchObject({ name: "renamed", enabled: true })
})

test("a change edited back to the current settings changes nothing and leaves other requests waiting", async () => {
  const w = setup()
  const id = await w.site()
  const first = await w.ask("request_web_site_update", { site: "demo", visibility: "public" })
  const second = await w.ask("request_web_site_update", { site: "demo", name: "renamed" })
  const result = await w.approve(first.session, { site: siteSettings(getSite(w.ctx, id)!) })
  expect(result).toMatchObject({ unchanged: true, changed_fields: [], admin_edited: true, visibility: "private" })
  expect(getSite(w.ctx, id)!.revision).toBe(1)
  expect(w.pending(second.session)).toBeDefined()

  await w.approve(second.session)
  expect(getSite(w.ctx, id)).toMatchObject({ name: "renamed", revision: 2 })
})

test("changing, switching or deleting an app cancels the changes the agent asked for, because they no longer fit it", async () => {
  const w = setup()
  const id = await w.site()
  const reasons: string[] = []
  const pending = async () => (await w.ask("request_web_site_update", { site: id, visibility: "public" })).session
  const cancelled = (session: string) => {
    expect(w.pending(session)).toBeUndefined()
    reasons.push(JSON.parse(w.ctx.db.get<{ record: string }>("SELECT record FROM approvals WHERE session_id = ?", session)!.record).cancelled.error)
  }
  const [edited, alsoAsked] = [await pending(), await pending()]
  await updateSite(w.ctx, w.alice, id, { ...siteSettings(getSite(w.ctx, id)!), name: "renamed" })
  cancelled(edited)
  cancelled(alsoAsked)
  const [approved, other] = [await pending(), (await w.ask("request_web_site_update", { site: id, name: "third" })).session]
  await w.approve(approved)
  cancelled(other)
  const off = (await w.ask("request_web_site_update", { site: id, name: "third" })).session
  await setSiteEnabled(w.ctx, w.alice, id, false)
  cancelled(off)
  const on = (await w.ask("request_web_site_update", { site: id, name: "third" })).session
  await setSiteEnabled(w.ctx, w.alice, id, true)
  cancelled(on)
  const deleted = (await w.ask("request_web_site_update", { site: id, name: "third" })).session
  deleteSite(w.ctx, w.alice, id)
  cancelled(deleted)
  expect(reasons).toEqual([...Array(5).fill("site_changed"), "site_deleted"])
})

test("asking to turn an app on starts it on approval, and asking to turn it off stops it", async () => {
  const w = setup()
  const id = await w.site()
  const off = await w.ask("request_web_site_update", { site: "demo", enabled: false })
  expect(await w.approve(off.session)).toMatchObject({ enabled: false, status: "turned off", changed_fields: ["enabled"] })
  const on = await w.ask("request_web_site_update", { site: "demo", enabled: true })
  expect(await w.approve(on.session)).toMatchObject({ enabled: true, status: "starting", changed_fields: ["enabled"] })
  expect(getSite(w.ctx, id)!.enabled).toBe(1)
})

test("an app that uses a credential which is gone can only be changed together with its list of credentials", async () => {
  const w = setup()
  const key = w.secret("old-key", ["OLD_KEY"])
  await w.site({ credentialIds: [key] })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "credential", key, false)
  const refusal = await w.refusal("request_web_site_update", { site: "demo", name: "renamed" })
  expect(refusal).toContain("no longer available")
  expect(refusal).not.toContain("old-key")
  w.llm.script.push(use(["web_list", { site: "demo" }]), say("ok"))
  const listing = JSON.parse((await w.answer(await w.start({ text: "show it" }))).output)
  expect(listing).toMatchObject({ name: "demo", credentials: ["[revoked]"], enabled: false })
  const { session } = await w.ask("request_web_site_update", { site: "demo", credentials: [], enabled: true })
  expect(await w.approve(session)).toMatchObject({ credentials: [], enabled: true })
})

test("a secret value in a setting is hidden from the agent, survives an unrelated change and can't be sent back hidden", async () => {
  const w = setup()
  const login = w.secret("login", ["DB_PASSWORD"])
  const value = "login-DB_PASSWORD-secret-value"
  const id = await w.service({ env: [{ key: "PASSWORD", value }], credentialIds: [login] })
  w.llm.script.push(use(["service_list", { service: "db" }]), say("ok"))
  const listing = (await w.answer(await w.start({ text: "show it" }))).output
  expect(listing).not.toContain(value)
  const shown = JSON.parse(listing).env_vars
  expect(await w.refusal("request_service_update", { service: "db", env_vars: { ...shown, MODE: "dev" } })).toContain("env_vars")

  const { session } = await w.ask("request_service_update", { service: "db", stop_grace_s: 60 })
  expect(JSON.stringify(await w.approve(session))).not.toContain(value)
  expect(json(getService(w.ctx, id)!.env_vars)).toEqual({ PASSWORD: value })
})

test("a change to a service replaces the lists it names, clears what is null, keeps the rest and keeps the data of a detached volume", async () => {
  const w = setup()
  const pw = w.secret("pw", ["PASSWORD"])
  const id = await w.service({
    credentialIds: [pw],
    env: [{ key: "MODE", value: "dev" }],
    healthcheck: "true",
    mounts: [newVolume("pg"), newVolume("logs", "/logs")],
  })
  const { session, payload } = await w.ask("request_service_update", {
    service: "db",
    env_vars: { LEVEL: "info" },
    healthcheck_cmd: null,
    volumes: [{ name: "pg", mount_path: "/data" }],
  })
  expect(payload.service).toMatchObject({ credentialIds: [pw], healthcheck: "", target: { id, before: { healthcheck: "true" } } })
  expect(w.reviewed()).toMatch(/service-change/)
  const result = await w.approve(session)
  expect(result).toMatchObject({
    id,
    credentials: ["pw"],
    env_vars: { LEVEL: "info" },
    healthcheck_cmd: null,
    volumes: [{ name: "pg", mount_path: "/data", read_only: false }],
    status: "starting",
  })
  expect(result.changed_fields.toSorted()).toEqual(["env_vars", "healthcheck_cmd", "volumes"])
  expect(w.ctx.db.all("SELECT name FROM workspace_volumes ORDER BY name")).toEqual([{ name: "logs" }, { name: "pg" }])
})

test("changing the image of a running service reports it as updating, and changing nothing it runs with keeps it running", async () => {
  const w = setup()
  const id = await w.service()
  const image = await w.ask("request_service_update", { service: "db", image: "postgres:18" })
  expect(await w.approve(image.session)).toMatchObject({ image: "postgres:18", status: "downloading an image" })
  await until(() => w.serviceVms[0]!.containers.get(id)?.image.endsWith(":18") === true, "the new image")
  await serviceUp(w.ctx, w.teamWs, id)
  const off = await w.ask("request_service_update", { service: "db", enabled: false })
  expect(await w.approve(off.session)).toMatchObject({ status: "turned off" })
  const on = await w.ask("request_service_update", { service: "db", enabled: true, stop_grace_s: 20 })
  expect(await w.approve(on.session)).toMatchObject({ status: "starting", stop_grace_s: 20 })
  await serviceUp(w.ctx, w.teamWs, id)
})

test("a service whose registry or memory limit is no longer allowed can still be turned off, but not kept on", async () => {
  const w = setup()
  await w.service({ memoryMb: 512 })
  w.ctx.config.services.allowed_registries = ["ghcr.io"]
  expect(await w.refusal("request_service_update", { service: "db", stop_grace_s: 30 })).toMatch(/registr|image/i)
  expect(await w.refusal("request_service_update", { service: "db", image: "postgres:18", enabled: false })).toMatch(/registr|image/i)
  const { session } = await w.ask("request_service_update", { service: "db", enabled: false })
  expect(await w.approve(session)).toMatchObject({ enabled: false, changed_fields: ["enabled"] })
})

test("a change to a service can't take a volume another service writes to, an unknown field or an empty list where null clears it", async () => {
  const w = setup()
  await w.service()
  await w.service({ name: "other", ports: [5433], mounts: [newVolume("busy")] })
  const refusal = (args: object) => w.refusal("request_service_update", { service: "db", ...args })
  expect(await refusal({ volumes: [{ name: "busy", mount_path: "/data" }] })).toMatch(/other/)
  expect(await refusal({ command: [] })).toContain("Pass null to clear it")
  expect(await refusal({ healthcheck_cmd: "" })).toContain("Pass null to clear it")
  expect(await refusal({ ports: null })).toContain("Invalid arguments")
  expect(await refusal({ registry_credential: "nope" })).toContain("no credential named")
  expect(await refusal({ stop_grace_s: 30, env: { MODE: "dev" } })).toContain('"env"')
  expect(await refusal({ volumes: [{ name: "busy", mount_path: "/data", readonly: true }] })).toContain('"readonly"')
})

test("changing, switching or deleting a service cancels the changes the agent asked for", async () => {
  const w = setup()
  const id = await w.service()
  const pending = async () => (await w.ask("request_service_update", { service: id, stop_grace_s: 60 })).session
  const edited = await pending()
  await updateService(w.ctx, w.alice, w.teamWs, id, { ...serviceInput({ name: "renamed" }), enabled: true })
  expect(w.pending(edited)).toBeUndefined()
  const off = await pending()
  await setServiceEnabled(w.ctx, w.alice, w.teamWs, id, false)
  expect(w.pending(off)).toBeUndefined()
  const on = await pending()
  await setServiceEnabled(w.ctx, w.alice, w.teamWs, id, true)
  expect(w.pending(on)).toBeUndefined()
  const unchanged = await pending()
  await setServiceEnabled(w.ctx, w.alice, w.teamWs, id, true)
  expect(w.pending(unchanged)).toBeDefined()
  const deleted = await pending()
  await deleteService(w.ctx, w.alice, w.teamWs, id)
  expect(w.pending(deleted)).toBeUndefined()
})

test("switching what a schedule checks starts from that check's defaults and drops what the old check used", async () => {
  const w = setup()
  await w.site()
  const id = createSchedule(w.ctx, w.alice, w.teamWs, HEALTH)
  const refusal = (args: object) => w.refusal("request_schedule_update", { schedule: "health", ...args })
  expect(await refusal({ check_command: "./probe.sh" })).toContain("doesn't use check_command")
  expect(await refusal({ check_config: null })).toContain("needs its check_config")
  expect(await refusal({ check_kind: "none" })).toContain("needs a check")
  expect(await refusal({ check_kind: "none", mode: "plan", prompt: "Look.", cooldown_min: 5 })).toContain("doesn't use cooldown_min")
  expect(await refusal({ check_kind: "web_site" })).toContain("check_web_site")
  expect(await refusal({ mode: "plan" })).toContain("Write what the scheduled run should do")

  const { session } = await w.ask("request_schedule_update", { schedule: "health", check_kind: "web_site", check_web_site: "demo" })
  const result = await w.approve(session)
  expect(result).toMatchObject({ check_kind: "web_site", check_web_site: "demo", check_config: { path: "/" }, trigger_after_failures: 3 })
  expect(result.check_config).not.toHaveProperty("url")
  const back = await w.refusal("request_schedule_update", { schedule: "health", check_kind: "http" })
  expect(back).toContain("url")
  const none = await w.ask("request_schedule_update", { schedule: "health", check_kind: "none", mode: "plan", prompt: "Look around." })
  expect(await w.approve(none.session)).toMatchObject({ check_kind: "none", mode: "plan", prompt: "Look around." })
  expect(getSchedule(w.ctx, id)).toMatchObject({ check_config: null, check_web_site_id: null, trigger_after_failures: 1 })
})

test("making a schedule notify-only while a run is active needs the approver to agree to stop that run", async () => {
  const w = setup()
  const id = createSchedule(w.ctx, w.alice, w.teamWs, { ...HEALTH, mode: "plan", prompt: "Fix it." })
  const run = addSession(w.ctx, w.teamWs, { status: "awaiting_approval" })
  w.ctx.db.run("UPDATE schedules SET active_session_id = ? WHERE id = ?", run, id)
  const { session } = await w.ask("request_schedule_update", { schedule: "health", mode: "script" })
  const url = `/api/approvals/${w.pending(session)!.id}/decide`
  const refused = await w.api("POST", url, { decision: "approve" })
  expect(refused.status).toBe(409)
  expect(await refused.json()).toMatchObject({ error: { code: "schedule_running" } })
  expect(w.pending(session)).toBeDefined()
  expect(getSchedule(w.ctx, id)!.mode).toBe("plan")

  w.llm.script.push(say("done"))
  await w.api.json("POST", `${url}?abort_active=true`, { decision: "approve" })
  await w.idle()
  expect(JSON.parse((await w.answer(session)).output)).toMatchObject({ mode: "script", prompt: null, aborted_session_id: run })
  expect(getSession(w.ctx, run)!.status).toBe("aborted")
})

test("changing what or how a schedule checks forgets its earlier failures", async () => {
  const w = setup()
  const id = createSchedule(w.ctx, w.alice, w.teamWs, HEALTH)
  const fail = () => w.ctx.db.run("UPDATE schedules SET consecutive_failures = 2, last_error = 'check_error' WHERE id = ?", id)
  fail()
  const rename = await w.ask("request_schedule_update", { schedule: "health", name: "api health" })
  await w.approve(rename.session)
  expect(getSchedule(w.ctx, id)).toMatchObject({ name: "api health", consecutive_failures: 2, last_error: "check_error" })
  const timeout = await w.ask("request_schedule_update", { schedule: "api health", check_timeout_s: 60 })
  await w.approve(timeout.session)
  expect(getSchedule(w.ctx, id)).toMatchObject({ check_timeout_s: 60, consecutive_failures: 0, last_error: null })
})

test("a schedule whose credential is gone needs a new list, and deleting the app it checks cancels the request", async () => {
  const w = setup()
  const token = w.secret("token")
  const id = createSchedule(w.ctx, w.alice, w.teamWs, { ...DAILY, mode: "execution", credentialIds: [token] })
  deleteScoped(w.ctx, w.alice, "credential", token)
  const schedule = getSchedule(w.ctx, id) as ScheduleRow
  if (json<string[]>(schedule.credential_ids).length) {
    expect(await w.refusal("request_schedule_update", { schedule: "nightly", max_runtime_min: 60 })).toContain("no longer available")
  }
  const site = await w.site()
  const { session } = await w.ask("request_schedule_update", {
    schedule: "nightly",
    credentials: [],
    check_kind: "web_site",
    check_web_site: "demo",
  })
  expect(w.pending(session)).toBeDefined()
  deleteSite(w.ctx, w.alice, site)
  expect(w.pending(session)).toBeUndefined()
})

test("when a feature was turned off on the server, waiting changes are cancelled, except for switching off a check of an app", async () => {
  const w = setup()
  const site = await w.site()
  await w.service()
  createSchedule(w.ctx, w.alice, w.teamWs, { ...HEALTH, checkKind: "web_site", checkConfig: { path: "/" }, checkWebSiteId: site })
  createSchedule(w.ctx, w.alice, w.teamWs, { ...HEALTH, name: "second", checkKind: "web_site", checkConfig: { path: "/" }, checkWebSiteId: site })
  const app = await w.ask("request_web_site_update", { site: "demo", visibility: "public" })
  const service = await w.ask("request_service_update", { service: "db", stop_grace_s: 60 })
  const cooldown = await w.ask("request_schedule_update", { schedule: "health", cooldown_min: 5 })
  const off = await w.ask("request_schedule_update", { schedule: "second", enabled: false })
  w.ctx.config.web.base_domain = ""
  w.ctx.config.services.enabled = false
  voidWebApprovals(w.ctx)
  voidServiceApprovals(w.ctx)
  for (const { session } of [app, service, cooldown]) expect(w.pending(session)).toBeUndefined()
  expect(await w.approve(off.session)).toMatchObject({ name: "second", enabled: false })

  expect(await w.refusal("request_schedule_update", { schedule: "health", cooldown_min: 5 })).toContain("Web app checks can't run")
  const later = await w.ask("request_schedule_update", { schedule: "health", enabled: false })
  expect(await w.approve(later.session)).toMatchObject({ enabled: false })
})

test("editing a schedule while the automatic review runs drops the request instead of asking to approve outdated settings", async () => {
  const w = setup()
  const id = createSchedule(w.ctx, w.alice, w.teamWs, DAILY)
  const llm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (JSON.stringify(call.messages).includes("<schedule-change>")) updateSchedule(w.ctx, w.alice, w.teamWs, id, { ...DAILY, maxRuntimeMin: 45 })
    return llm(call)
  }
  expect(await w.refusal("request_schedule_update", { schedule: "nightly", max_runtime_min: 60 })).toContain("changed or restarted just now")
  expect(getSchedule(w.ctx, id)!.max_runtime_min).toBe(45)
})

test("a scheduled run is not offered the tools that ask for a change", async () => {
  const w = setup()
  createSchedule(w.ctx, w.alice, w.teamWs, DAILY)
  w.llm.script.push(say("done"))
  tickSchedules(w.ctx, new Date(Date.now() + 86_400_000))
  await w.idle()
  expect(toolNames(w.llm.calls.at(-1)!).filter((name) => name.startsWith("request_"))).toEqual([])
  expect(w.llm.calls.at(-1)!.system).not.toContain("request_")
})

test("switching a command check to an address check works when the credential of the old check is gone, because the new check doesn't use it", async () => {
  const w = setup()
  const token = w.secret("probe-key", ["PROBE_KEY"])
  createSchedule(w.ctx, w.alice, w.teamWs, {
    ...DAILY,
    name: "health",
    mode: "script",
    prompt: "",
    checkKind: "command",
    checkCommand: "./probe.sh",
    checkCredentialIds: [token],
  })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "credential", token, false)
  const { session } = await w.ask(
    "request_schedule_update",
    { schedule: "health", check_kind: "http", check_config: { url: "http://151.101.1.1/health" } },
    say("ok"),
  )
  expect(w.pending(session), (await w.answer(session))?.output).toBeDefined()
})

test("a secret that was hidden from the agent in a service's settings stays hidden after the agent has the credential removed", async () => {
  const w = setup()
  const login = w.secret("login", ["DB_PASSWORD"])
  const value = "login-DB_PASSWORD-secret-value"
  const id = await w.service({ env: [{ key: "PASSWORD", value }], credentialIds: [login] })
  w.llm.script.push(use(["service_list", { service: "db" }]), say("ok"))
  expect((await w.answer(await w.start({ text: "show it" }))).output).not.toContain(value)

  const { session } = await w.ask("request_service_update", { service: "db", credentials: [] }, say("ok"))
  await w.decide(session, { decision: "approve" })
  expect(json(getService(w.ctx, id)!.credential_ids)).toEqual([])
  expect((await w.answer(session)).output).not.toContain(value)
})

test("approving a change twice says it was already decided instead of telling the approver to reject it", async () => {
  const w = setup()
  await w.site()
  const { session } = await w.ask("request_web_site_update", { site: "demo", visibility: "public" }, say("ok"))
  const url = `/api/approvals/${w.pending(session)!.id}/decide`
  const approve = client(w.ctx, w.alice)
  const [first, second] = await Promise.all([approve("POST", url, { decision: "approve" }), approve("POST", url, { decision: "approve" })])
  await w.idle()
  expect(first.status).toBe(200)
  expect(await second.json()).toMatchObject({ error: { message: expect.stringContaining("already decided") } })
  expect(getSite(w.ctx, JSON.parse((await w.answer(session)).output).id)).toMatchObject({ visibility: "public" })
})

test("a new service with a setting that is too long is refused in a sentence, not with raw validation output", async () => {
  const w = setup()
  const { session } = await w.ask("request_service", { name: "db", image: "postgres:17", healthcheck_cmd: "x".repeat(5000) }, say("ok"))
  const { output } = await w.answer(session)
  expect(output).not.toMatch(/"code"|"path"/)
  expect(output).toContain("Health check")
})

test("a registry credential's secret in a service's settings is hidden from the agent like any other credential's", async () => {
  const w = setup()
  const registry = w.secret("ghcr", ["REGISTRY_USERNAME", "REGISTRY_PASSWORD"])
  const value = "ghcr-REGISTRY_PASSWORD-secret-value"
  await w.service({ registryCredentialId: registry, env: [{ key: "TOKEN", value }] })
  w.llm.script.push(use(["service_list", { service: "db" }]), say("ok"))
  expect((await w.answer(await w.start({ text: "show it" }))).output).not.toContain(value)
})

test("a schedule that runs more often than the server now allows can be switched off", async () => {
  const w = setup()
  createSchedule(w.ctx, w.alice, w.teamWs, { ...DAILY, rrule: "FREQ=HOURLY" })
  w.ctx.config.limits.min_schedule_interval_min = 120
  const { session } = await w.ask("request_schedule_update", { schedule: "nightly", enabled: false }, say("ok"))
  expect(w.pending(session), (await w.answer(session))?.output).toBeDefined()
})

test("a request isn't sent to the approver when a credential it adds is turned off during the automatic review", async () => {
  const w = setup()
  await w.site()
  const key = w.secret("mail", ["MAIL_KEY"])
  const llm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (JSON.stringify(call.messages).includes("<web-app-change>")) setResourceEnabled(w.ctx, w.alice, w.teamWs, "credential", key, false)
    return llm(call)
  }
  const { session } = await w.ask("request_web_site_update", { site: "demo", credentials: ["mail"] }, say("ok"))
  expect(w.pending(session)).toBeUndefined()
  expect((await w.answer(session)).isError).toBe(true)
})

test("restarting a service doesn't cancel a change that waits for approval, because its settings stay the same", async () => {
  const w = setup()
  const id = await w.service()
  const { session } = await w.ask("request_service_update", { service: "db", memory_mb: 512 })
  expect((await w.api("POST", `/api/workspaces/${w.teamWs}/services/${id}/restart`)).status).toBe(200)
  expect(w.pending(session)).toBeDefined()
  expect(await w.approve(session)).toMatchObject({ memory_mb: 512, changed_fields: ["memory_mb"] })
})

test("the agent is told why its request was cancelled and what to do about it", async () => {
  const w = setup()
  const id = await w.site()
  const { session } = await w.ask("request_web_site_update", { site: "demo", visibility: "public" })
  await setSiteEnabled(w.ctx, w.alice, id, false)
  w.llm.script.push(say("ok"))
  expect((await w.api("POST", `/api/sessions/${session}/messages`, { text: "and now?" })).status).toBe(200)
  await w.idle()
  const told = JSON.stringify(w.llm.calls.at(-1)!.messages)
  expect(told).toContain("The web app was changed while the request was waiting. If it is still needed, look at the current state and ask again.")
})

test("a secret in a prompt or command stays hidden from the agent after a change that removes its credential", async () => {
  const w = setup()
  const login = w.secret("login", ["DB_PASSWORD"])
  const secret = "login-DB_PASSWORD-secret-value"
  createSchedule(w.ctx, w.alice, w.teamWs, { ...DAILY, prompt: `Sign in with ${secret}.`, mode: "execution", credentialIds: [login] })
  await createSite(w.ctx, w.alice, w.teamWs, { ...siteInput(4000, { command: `TOKEN=${secret} npm start`, credentialIds: [login] }), enabled: false })
  for (const [tool, target] of [
    ["request_schedule_update", { schedule: "nightly" }],
    ["request_web_site_update", { site: "demo" }],
  ] as const) {
    const { session } = await w.ask(tool, { ...target, credentials: [] })
    const answer = JSON.stringify(await w.approve(session))
    expect(answer).toContain("[REDACTED:DB_PASSWORD]")
    expect(answer).not.toContain(secret)
  }
})

test("a secret with an apostrophe in a service's command is refused like any other secret", async () => {
  const w = setup()
  const env = [{ key: "DB_PASSWORD", value: "it's a secret value", secret: true }]
  const scope = `group:${w.team}` as const
  const login = createCredential(w.ctx, w.alice, {
    scope,
    kind: "env",
    name: "login",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env,
  })
  w.enable("credential", login)
  await w.service({ credentialIds: [login] })
  expect(await w.refusal("request_service_update", { service: "db", command: ["postgres", "--password", env[0]!.value] })).toContain("command")
  expect(w.llm.safety).toEqual([])
})

test("a change can't be approved while hortus is paused or the workspace is over its storage quota, and the request stays open", async () => {
  const w = setup()
  createSchedule(w.ctx, w.alice, w.teamWs, DAILY)
  await createSite(w.ctx, w.alice, w.teamWs, { ...siteInput(4000), enabled: false })
  await createService(w.ctx, w.alice, w.teamWs, { ...serviceInput(), enabled: false })
  const sessions = [
    (await w.ask("request_schedule_update", { schedule: "nightly", max_runtime_min: 60 })).session,
    (await w.ask("request_web_site_update", { site: "demo", port: 4001 })).session,
    (await w.ask("request_service_update", { service: "db", stop_grace_s: 60 })).session,
  ]
  const approvals = () => Promise.all(sessions.map(async (id) => w.api("POST", `/api/approvals/${w.pending(id)!.id}/decide`, { decision: "approve" })))
  writeFileSync(w.ctx.paths.paused, "")
  for (const response of await approvals()) expect(await response.json()).toMatchObject({ error: { code: "limit_reached" } })
  rmSync(w.ctx.paths.paused)
  const { fs_path } = w.ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", w.teamWs)!
  writeFileSync(join(fs_path, "workspace", "big"), Buffer.alloc(3 * 1024 * 1024))
  w.ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", w.teamWs)
  for (const id of sessions) w.ctx.runtime.evictSessionVm(id)
  for (const { status } of await approvals()) expect(status).toBe(507)
  for (const id of sessions) expect(w.row(id).status).toBe("awaiting_approval")
  expect(getSite(w.ctx, w.ctx.db.get<{ id: string }>("SELECT id FROM workspace_web_sites")!.id)!.port).toBe(4000)
})

test("a schedule change isn't sent to the approver when the app it would check is deleted during the automatic review", async () => {
  const w = setup()
  createSchedule(w.ctx, w.alice, w.teamWs, DAILY)
  const site = await createSite(w.ctx, w.alice, w.teamWs, { ...siteInput(4000), enabled: false })
  const llm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (JSON.stringify(call.messages).includes("<schedule-change>")) deleteSite(w.ctx, w.alice, site)
    return llm(call)
  }
  await w.refusal("request_schedule_update", { schedule: "nightly", check_kind: "web_site", check_web_site: "demo" })
})

test("a misspelled field of check_config is refused instead of asking for a check without it", async () => {
  const w = setup()
  createSchedule(w.ctx, w.alice, w.teamWs, HEALTH)
  const check_config = { url: "http://151.101.1.1/health", expected_status: [200, 204] }
  expect(await w.refusal("request_schedule_update", { schedule: "health", check_config })).toContain('"expected_status"')
})

test("a schedule change that waited since before the previous settings were recorded still shows what it would replace", async () => {
  const w = setup()
  createSchedule(w.ctx, w.alice, w.teamWs, { ...HEALTH, ...DAILY })
  const { session } = await w.ask("request_schedule_update", { schedule: "nightly", prompt: "New." })
  w.ctx.db.run("UPDATE approvals SET payload = json_remove(payload, '$.schedule.target.before', '$.schedule.checkKind'), record = NULL")
  const { payload } = approvalViewer(w.ctx, w.alice)(w.ctx.db.get<ApprovalRow>("SELECT * FROM approvals WHERE session_id = ?", session)!)!
  expect(payload.schedule).toMatchObject({ prompt: "New.", checkKind: "http", target: { before: { prompt: DAILY.prompt } } })
})

function useRelay(w: ReturnType<typeof setup>, policy: Parameters<typeof completeEnrollment>[2]["policy"]) {
  const names = { instanceId: "demo", consoleHost: "hortus.test", webBaseDomain: "apps.test" }
  completeEnrollment(w.ctx, beginEnrollment(w.ctx, "relay.example.net", null), { ...names, policy })
  w.ctx.config.relay.enabled = true
}

test("approving a change that turns an app on past the relay's limit needs another app to be turned off, which cancels requests to change that one", async () => {
  const w = setup()
  const id = await w.site()
  await setSiteEnabled(w.ctx, w.alice, id, false)
  const other = addWebSite(w.ctx, w.aliceWs, { subdomain: "other" })
  useRelay(w, { max_web_sites: 1 })
  const onOther = addSession(w.ctx, w.aliceWs, { status: "awaiting_approval" })
  w.ctx.db.run(
    "INSERT INTO approvals (id, kind, session_id, payload, status, created) VALUES ('ap_other', 'web_site_update', ?, ?, 'pending', '')",
    onOther,
    JSON.stringify({ callId: "c", site: { visibility: "public", target: { id: other, revision: 1 } } }),
  )
  const { session } = await w.ask("request_web_site_update", { site: "demo", enabled: true })
  const url = `/api/approvals/${w.pending(session)!.id}/decide`
  const refused = await w.api("POST", url, { decision: "approve" })
  expect(refused.status).toBe(409)
  expect(await refused.json()).toMatchObject({ error: { code: "app_limit" } })
  expect(w.pending(session)).toBeDefined()
  expect([getSite(w.ctx, id)!.enabled, getSite(w.ctx, other)!.enabled]).toEqual([0, 1])

  expect(await w.approve(session, { swapSiteId: other })).toMatchObject({ enabled: true, changed_fields: ["enabled"] })
  expect([getSite(w.ctx, id)!.enabled, getSite(w.ctx, other)!.enabled]).toEqual([1, 0])
  expect(w.pending(onOther)).toBeUndefined()
})

test("an approved change that makes an app public ends its private sign-ins, clears its cached copies and keeps its edge caching", async () => {
  const w = setup()
  const id = await w.site({ cacheMode: "bypass" })
  useRelay(w, {})
  const { sign_in_epoch } = getSite(w.ctx, id)!
  const { session } = await w.ask("request_web_site_update", { site: "demo", visibility: "public" })
  await w.approve(session)
  expect(getSite(w.ctx, id)).toMatchObject({ visibility: "public", cache_mode: "bypass", sign_in_epoch: sign_in_epoch + 1 })
  expect(w.ctx.db.get<{ purge_count: number }>("SELECT purge_count FROM relay_sites WHERE site_id = ?", id)).toEqual({ purge_count: 1 })
})

test("an approver can change an app's edge caching together with what the agent asked for", async () => {
  const w = setup()
  const id = await w.site()
  const { session, payload } = await w.ask("request_web_site_update", { site: "demo", visibility: "public" })
  const { name, subdomain, command, port, cwd, credentialIds } = payload.site!
  const result = await w.approve(session, { site: { name, subdomain, command, port, cwd, credentialIds, visibility: "public", cacheMode: "respect_origin" } })
  expect(result).toMatchObject({ admin_edited: true, changed_fields: expect.arrayContaining(["visibility", "cache_mode"]) })
  expect(getSite(w.ctx, id)!.cache_mode).toBe("respect_origin")
})

test("a request to change an app is cancelled when the relay or a System Admin turns the app off", async () => {
  const w = setup()
  const id = await w.site()
  useRelay(w, {})
  const capabilities = new Set(CAPABILITIES)
  const byRelay = await w.ask("request_web_site_update", { site: "demo", command: "npm run other" })
  const policy = { plan: "free", max_web_sites: 1, allow_public_sites: true, custom_domains_allowed: false, max_custom_domains: 0 } as const
  const ack = { revision: 1, console_accepted: true, ssh_accepted: true, accepted: [], custom_domains: [], policy }
  applyReply(w.ctx, buildRoutes(w.ctx, capabilities), { ...ack, rejected: [{ site_id: id, subdomain: "demo", reason: "quota_exceeded" }] }, capabilities)
  expect(getSite(w.ctx, id)).toMatchObject({ enabled: 0, last_error: "relay_quota_exceeded" })
  expect(w.pending(byRelay.session)).toBeUndefined()

  await setSiteEnabled(w.ctx, w.alice, id, true)
  const byAdmin = await w.ask("request_web_site_update", { site: "demo", command: "npm run other" })
  await setSiteEnabled(w.ctx, w.root, id, false)
  expect(getSite(w.ctx, id)).toMatchObject({ enabled: 0, last_error: "turned_off_by_system_admin" })
  expect(w.pending(byAdmin.session)).toBeUndefined()
})
