import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs"
import type { Server as HttpServer } from "node:http"
import { dirname, join } from "node:path"
import { createAdaptorServer } from "@hono/node-server"
import Database from "better-sqlite3"
import { Hono } from "hono"
import { z } from "zod"

import { createCredentialBody, dataSourceReindexBody, inviteBody, pausedBody, providerBody } from "../shared/api.ts"
import { WEB_SERVICES, webServiceOf } from "../shared/search.ts"
import { imageCacheOf } from "./containers/mirror.ts"
import type { Ctx } from "./context.ts"
import { getWorkspace } from "./core/acl.ts"
import { initAdmin, resetPassword } from "./core/auth.ts"
import { setPaused } from "./core/egress.ts"
import { createCredential, minimalState, refreshStorageState } from "./core/resources.ts"
import { getSession } from "./core/sessions.ts"
import { createInvite } from "./core/users.ts"
import { newId } from "./crypto.ts"
import type { CredentialRow, ScheduleRow, UserRow } from "./db/rows.ts"
import { operatorCheck } from "./engine/checks.ts"
import { checkSandboxViews, restartCheckVm, stopCheckVm } from "./engine/checkvm.ts"
import { parseCwd } from "./engine/discovery.ts"
import { scheduleView } from "./engine/schedules.ts"
import { discovered } from "./engine/skills.ts"
import { runsOf, stopBackgroundRuns } from "./engine/subagents.ts"
import { ApiError, conflict, notFound } from "./errors.ts"
import { setProvider } from "./llm/index.ts"
import type { Paths } from "./paths.ts"
import { acceptTerms, finishEnrollment, previewEnrollment, relayStatus, startEnrollment, turnRelay } from "./relay/admin.ts"
import { caaRecords } from "./relay/caa.ts"
import { saveLogin } from "./relay/store.ts"
import { serviceVmOf } from "./services/sandbox.ts"
import * as services from "./services/services.ts"
import { hostKeyFingerprint } from "./ssh/keys.ts"
import { webVmOf } from "./web/sandbox.ts"
import { rebootWebSandbox, startWebSandbox, stopWebSandbox } from "./web/sites.ts"

const initBody = z.object({ username: z.string(), password: z.string() })
const mayBeKeyless = (name: string) => {
  const id = webServiceOf(name)
  return !!id && WEB_SERVICES[id].key !== "required"
}
const namedProviderBody = providerBody
  .extend({ name: z.string(), apiKey: z.string().trim().max(4096) })
  .refine((body) => body.apiKey || mayBeKeyless(body.name.trim()), { message: "The API key can't be empty.", path: ["apiKey"] })
const resetBody = z.object({ username: z.string() })
const workspaceBody = z.object({ workspaceId: z.string() })
const serviceBody = workspaceBody.extend({ service: z.string() })
const volumeBody = workspaceBody.extend({ volume: z.string() })
const diskResetBody = workspaceBody.extend({ force: z.boolean() })
const scheduleCheckBody = z.object({ scheduleId: z.string(), live: z.boolean() })
const contextBody = z.object({ workspaceId: z.string(), cwd: z.string().default(""), diagnostics: z.boolean().default(false) })
const sessionBody = z.object({ sessionId: z.string() })
const subagentCancelBody = sessionBody.extend({ runIds: z.array(z.string()).nullable() })
const importBody = z.object({
  username: z.string(),
  name: z.string().optional(),
  credentialId: z.string().optional(),
  description: z.string().default(""),
  targetDomains: z.array(z.string()).min(1, "List at least one site the sign-in is for."),
  storageState: createCredentialBody.shape.storageState.unwrap(),
})

const relayBody = z.object({ endpoint: z.string(), ca_bundle: z.string().nullable(), spki_pin: z.string().nullable() })
const enrollStartBody = z.object({
  relay: relayBody,
  tokenId: z.string().optional(),
  login: z.boolean().optional(),
  fresh: z.boolean().optional(),
  finishes: z.boolean().optional(),
  replace: z.boolean().optional(),
})
const loginBody = z.object({
  publicKey: z.string(),
  login: z.object({ device_code: z.string(), user_code: z.string(), verification_url: z.string(), interval_s: z.number(), expires: z.string() }),
})
const enrollResultBody = z.object({ publicKey: z.string(), relay: relayBody, answer: z.record(z.string(), z.unknown()) })
const enrollFinishBody = enrollResultBody.extend({ termsAccepted: z.string().nullable() })
const relayOnBody = z.object({ on: z.boolean() })
const termsBody = z.object({ directoryUrl: z.string() })

const FIELD_NAMES: Record<string, string> = {
  days: "--days",
  role: "--role",
  api: "--api",
  baseUrl: "--base-url",
  apiKey: "API key",
  username: "Username",
  password: "Password",
  name: "Name",
  paused: "State",
  storageState: "The file",
  targetDomains: "--domains",
  credentialId: "--credential",
  description: "--description",
}

function serviceIn(ctx: Ctx, body: unknown) {
  const { workspaceId, service: ref } = serviceBody.parse(body)
  const service = services.findService(ctx, workspaceId, ref)
  if (!service) throw notFound("Service")
  return { workspaceId, service }
}

export function createCliApp(ctx: Ctx) {
  const app = new Hono()

  app.onError((e, c) => {
    if (e instanceof ApiError) return c.json({ error: e.message }, e.status as 400)
    const issue = e instanceof z.ZodError ? e.issues[0] : undefined
    if (issue) return c.json({ error: `${FIELD_NAMES[String(issue.path[0])] ?? "Request"}: ${issue.message}` }, 400)
    if (e instanceof z.ZodError || e instanceof SyntaxError) return c.json({ error: "Invalid request." }, 400)
    console.error(e)
    return c.json({ error: "Something went wrong in hortusd." }, 500)
  })

  app.post("/init", async (c) => {
    const user = await initAdmin(ctx, initBody.parse(await c.req.json()))
    return c.json({ username: user.username })
  })
  app.post("/invite", async (c) => c.json(createInvite(ctx, "operator", inviteBody.parse(await c.req.json()))))
  app.post("/reset-password", async (c) => {
    const { username } = resetBody.parse(await c.req.json())
    const user = ctx.db.get<UserRow>("SELECT * FROM users WHERE username = ?", username.trim().toLowerCase())
    if (!user) throw notFound("User")
    return c.json({ password: await resetPassword(ctx, "operator", user.id) })
  })
  app.post("/provider", async (c) => {
    const { name, ...config } = namedProviderBody.parse(await c.req.json())
    setProvider(ctx, name, config)
    return c.json({ ok: true })
  })
  app.post("/cred/import-storage-state", async (c) => {
    const { username, ...rest } = importBody.parse(await c.req.json())
    const user = ctx.db.get<UserRow>("SELECT * FROM users WHERE username = ?", username.trim().toLowerCase())
    if (!user) throw notFound("User")
    if (user.disabled) throw conflict(`${user.username}'s account is disabled.`)
    const storageState = minimalState(rest.storageState, rest.targetDomains)
    if (rest.credentialId) {
      const row = ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", rest.credentialId)
      if (row?.scope !== `user:${user.id}` || row.kind !== "storage_state") {
        throw conflict(`That is not a personal browser sign-in of ${user.username}. Group and global sign-ins are refreshed from the Console.`)
      }
      refreshStorageState(ctx, user, rest.credentialId, { targetDomains: rest.targetDomains, storageState })
      return c.json({ id: rest.credentialId })
    }
    const input = createCredentialBody.parse({
      ...rest,
      storageState,
      scope: `user:${user.id}`,
      kind: "storage_state",
      confidentiality: "PRIVATE",
      acl: [{ kind: "user", id: user.id }],
    })
    return c.json({ id: createCredential(ctx, user, input) })
  })
  app.post("/web/status", (c) => {
    const rows = ctx.db.all<{ id: string; name: string; sites: number; enabled: number }>(
      "SELECT w.id, w.name, COUNT(s.id) AS sites, COALESCE(SUM(s.enabled), 0) AS enabled FROM workspaces w JOIN workspace_web_sites s ON s.workspace_id = w.id GROUP BY w.id ORDER BY w.name",
    )
    return c.json({
      baseDomain: ctx.config.web.base_domain,
      workspaces: rows.map((row) => {
        const state = webVmOf(ctx, row.id)
        return { ...row, status: state?.status ?? "stopped", error: state?.error ?? null }
      }),
    })
  })
  app.post("/web/start", async (c) => (await startWebSandbox(ctx, "operator", workspaceBody.parse(await c.req.json()).workspaceId), c.json({ ok: true })))
  app.post("/web/stop", async (c) => (await stopWebSandbox(ctx, "operator", workspaceBody.parse(await c.req.json()).workspaceId), c.json({ ok: true })))
  app.post("/web/reboot", async (c) => (await rebootWebSandbox(ctx, "operator", workspaceBody.parse(await c.req.json()).workspaceId), c.json({ ok: true })))
  app.post("/service/status", (c) => {
    const rows = ctx.db.all<{ id: string; name: string; services: number; enabled: number }>(
      "SELECT w.id, w.name, COUNT(s.id) AS services, COALESCE(SUM(s.enabled), 0) AS enabled FROM workspaces w JOIN workspace_services s ON s.workspace_id = w.id GROUP BY w.id ORDER BY w.name",
    )
    return c.json({
      on: ctx.config.services.enabled,
      workspaces: rows.map((row) => {
        const state = serviceVmOf(ctx, row.id)
        return { ...row, status: state?.status ?? "stopped", error: state?.error ?? null }
      }),
    })
  })
  app.post("/service/list", async (c) => {
    const { workspaceId } = workspaceBody.parse(await c.req.json())
    if (!getWorkspace(ctx, workspaceId)) throw notFound("Workspace")
    return c.json({ services: services.serviceViews(ctx, [workspaceId]), volumes: services.volumeViews(ctx, [workspaceId]) })
  })
  for (const [action, run] of [
    ["start", services.startServiceSandbox],
    ["stop", services.stopServiceSandbox],
    ["reboot", services.rebootServiceSandbox],
  ] as const) {
    app.post(`/service/${action}`, async (c) => (await run(ctx, "operator", workspaceBody.parse(await c.req.json()).workspaceId), c.json({ ok: true })))
  }
  app.post("/service/restart", async (c) => {
    const { workspaceId, service } = serviceIn(ctx, await c.req.json())
    return c.json({ name: service.name, ...(await services.restartService(ctx, "operator", workspaceId, service.id)) })
  })
  app.post("/service/pull", async (c) => {
    const { workspaceId, service } = serviceIn(ctx, await c.req.json())
    await services.updateServiceImage(ctx, "operator", workspaceId, service.id)
    return c.json({ name: service.name })
  })
  app.post("/service/logs", async (c) => {
    const { workspaceId, service } = serviceIn(ctx, await c.req.json())
    return c.json(services.serviceLogs(ctx, "operator", workspaceId, service.id, 0))
  })
  app.post("/service/prune-images", async (c) => {
    const { workspaceId } = workspaceBody.parse(await c.req.json())
    return c.json({ freedBytes: await services.pruneImages(ctx, "operator", workspaceId) })
  })
  app.post("/service/disk-reset", async (c) => {
    const { workspaceId, force } = diskResetBody.parse(await c.req.json())
    await services.resetServicesDisk(ctx, "operator", workspaceId, force)
    return c.json({ ok: true })
  })
  app.post("/volume/delete", async (c) => {
    const { workspaceId, volume } = volumeBody.parse(await c.req.json())
    const found = services.volumeViews(ctx, [workspaceId]).find((view) => view.id === volume || view.name === volume)
    if (!found) throw notFound("Volume")
    await services.deleteVolume(ctx, "operator", workspaceId, found.id)
    return c.json({ name: found.name })
  })
  app.post("/oci-cache/status", (c) => c.json(imageCacheOf(ctx).status()))
  app.post("/oci-cache/purge", (c) => c.json({ freedBytes: imageCacheOf(ctx).purge() }))
  app.post("/check/status", (c) =>
    c.json({
      sandboxes: checkSandboxViews(ctx, "operator").map((view) => ({
        ...view,
        name: getWorkspace(ctx, view.workspaceId)?.name ?? "",
        checks: view.scheduleIds.map((id) => ctx.db.get<{ name: string }>("SELECT name FROM schedules WHERE id = ?", id)?.name ?? id),
      })),
    }),
  )
  app.post("/check/stop", async (c) => {
    const { workspaceId } = workspaceBody.parse(await c.req.json())
    const stopped = await stopCheckVm(ctx, "operator", workspaceId)
    return c.json({ stopped, name: getWorkspace(ctx, workspaceId)?.name ?? workspaceId })
  })
  app.post("/check/restart", async (c) => {
    const { workspaceId } = workspaceBody.parse(await c.req.json())
    const stopped = await restartCheckVm(ctx, "operator", workspaceId)
    return c.json({ stopped, name: getWorkspace(ctx, workspaceId)?.name ?? workspaceId })
  })
  app.post("/schedule/list", async (c) => {
    const { workspaceId } = workspaceBody.parse(await c.req.json())
    if (!getWorkspace(ctx, workspaceId)) throw notFound("Workspace")
    const rows = ctx.db.all<ScheduleRow>("SELECT * FROM schedules WHERE workspace_id = ? ORDER BY name, id", workspaceId)
    return c.json({ schedules: rows.map(scheduleView) })
  })
  app.post("/context/inspect", async (c) => {
    const { workspaceId, cwd, diagnostics } = contextBody.parse(await c.req.json())
    const w = getWorkspace(ctx, workspaceId)
    if (!w) throw notFound("Workspace")
    return c.json({ name: w.name, context: await discovered(ctx, null, w, parseCwd(cwd), { diagnostics }) })
  })
  app.post("/schedule/check", async (c) => {
    const { scheduleId, live } = scheduleCheckBody.parse(await c.req.json())
    return c.json({ run: await operatorCheck(ctx, scheduleId, !live) })
  })
  app.post("/session/subagents", async (c) => {
    const { sessionId } = sessionBody.parse(await c.req.json())
    if (!getSession(ctx, sessionId)) throw notFound("Session")
    return c.json({ runs: runsOf(ctx, sessionId) })
  })
  app.post("/session/subagent-cancel", async (c) => {
    const { sessionId, runIds } = subagentCancelBody.parse(await c.req.json())
    if (!getSession(ctx, sessionId)) throw notFound("Session")
    return c.json(stopBackgroundRuns(ctx, sessionId, runIds))
  })
  app.post("/ssh/fingerprint", (c) => {
    const fingerprint = ctx.config.ssh.listen ? hostKeyFingerprint(ctx) : null
    if (!fingerprint) throw conflict("SSH is turned off on this server. Set ssh.listen in hortusd.json and restart hortusd to turn it on.")
    return c.json({ fingerprint })
  })
  app.post("/relay/status", (c) => c.json(relayStatus(ctx)))
  app.post("/relay/on", async (c) => c.json(await turnRelay(ctx, relayOnBody.parse(await c.req.json()).on)))
  app.post("/relay/terms", async (c) => (acceptTerms(ctx, termsBody.parse(await c.req.json()).directoryUrl), c.json({ ok: true })))
  app.post("/relay/caa", async (c) => c.json(await caaRecords(ctx)))
  app.post("/relay/enroll/start", async (c) => c.json(startEnrollment(ctx, enrollStartBody.parse(await c.req.json()))))
  app.post("/relay/enroll/login", async (c) => {
    const { publicKey, login } = loginBody.parse(await c.req.json())
    saveLogin(ctx, publicKey, login)
    return c.json({ ok: true })
  })
  app.post("/relay/enroll/preview", async (c) => c.json(previewEnrollment(ctx, enrollResultBody.parse(await c.req.json()))))
  app.post("/relay/enroll/finish", async (c) => {
    const { termsAccepted, ...result } = enrollFinishBody.parse(await c.req.json())
    return c.json(await finishEnrollment(ctx, result, termsAccepted))
  })
  app.post("/paused", async (c) => {
    setPaused(ctx, "operator", pausedBody.parse(await c.req.json()).paused)
    return c.json({ ok: true })
  })
  app.post("/data-source/status", (c) => c.json(ctx.embeddings.status()))
  app.post("/data-source/reindex", async (c) => {
    const { dataSourceId, mode } = dataSourceReindexBody.parse(await c.req.json())
    ctx.embeddings.enqueueReindex({ dataSourceId, mode })
    return c.json({ ok: true, queued: true })
  })
  app.post("/data-source/prefetch-notify", (c) => {
    ctx.embeddings.wake({ clearBreaker: true })
    return c.json({ ok: true })
  })
  return app
}

const MAX_SOCKET_PATH = 107

export function assertSocketPath(paths: Paths): void {
  const longest = Math.max(...[paths.cliSock, join(paths.vmRun, newId("vm"), "home.sock")].map((path) => Buffer.byteLength(path)))
  if (longest > MAX_SOCKET_PATH) throw new Error(`${paths.home} is too long a path for hortus. Choose a shorter HORTUS_HOME.`)
}

export async function claimHome(paths: Paths): Promise<{ close(): void }> {
  const lockPath = join(dirname(paths.cliSock), "daemon.lock")
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  const lock = new Database(lockPath, { timeout: 0 })
  try {
    lock.exec("BEGIN EXCLUSIVE")
  } catch (error) {
    lock.close()
    if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error
    throw new Error(`Another hortusd is already running on ${paths.home}.`, { cause: error })
  }
  return lock
}

export function serveCli(ctx: Ctx): HttpServer {
  if (existsSync(ctx.paths.cliSock)) unlinkSync(ctx.paths.cliSock)
  const server = createAdaptorServer({ fetch: createCliApp(ctx).fetch }) as HttpServer
  server.listen(ctx.paths.cliSock, () => chmodSync(ctx.paths.cliSock, 0o600))
  return server
}
