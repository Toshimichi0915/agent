import { closeSync, createReadStream, existsSync, fstatSync } from "node:fs"
import { extname, join } from "node:path"
import { Readable } from "node:stream"
import type { HttpBindings } from "@hono/node-server"
import { serveStatic } from "@hono/node-server/serve-static"
import { zValidator } from "@hono/zod-validator"
import { Hono, type Context } from "hono"
import { bodyLimit } from "hono/body-limit"
import { deleteCookie, getCookie, setCookie } from "hono/cookie"
import { HTTPException } from "hono/http-exception"
import { streamSSE } from "hono/streaming"
import ipaddr from "ipaddr.js"
import type { z } from "zod"

import * as schema from "../../shared/api.ts"
import type { ApiErrorBody, DiskUsage, Platform, ResourceKind } from "../../shared/model.ts"
import { validReturnTo } from "../../shared/web.ts"
import { imageCacheOf } from "../containers/mirror.ts"
import type { Ctx } from "../context.ts"
import { accessibleWorkspace, getWorkspace, isWorkspaceAdmin, requireSysAdmin } from "../core/acl.ts"
import * as auth from "../core/auth.ts"
import * as channels from "../core/channels.ts"
import * as dataSources from "../core/data-sources.ts"
import { workspaceUsage } from "../core/disk.ts"
import { openAttachment, previewDocument } from "../core/document-preview.ts"
import * as egress from "../core/egress.ts"
import * as files from "../core/files.ts"
import * as groups from "../core/groups.ts"
import { gitInspect } from "../core/inspect.ts"
import * as integrations from "../core/integrations.ts"
import * as library from "../core/library.ts"
import * as loginVms from "../core/loginvm.ts"
import { markNotificationsRead } from "../core/notify.ts"
import { paletteSearch } from "../core/palette-search.ts"
import * as resources from "../core/resources.ts"
import { admitSearch, track } from "../core/search-requests.ts"
import { syncNow } from "../core/sync.ts"
import * as triggers from "../core/triggers.ts"
import * as uploads from "../core/uploads.ts"
import * as users from "../core/users.ts"
import { visitOf } from "../core/visits.ts"
import * as workspaces from "../core/workspaces.ts"
import type { UserRow } from "../db/rows.ts"
import * as sessions from "../engine/actions.ts"
import { decideApproval } from "../engine/approvals.ts"
import * as checks from "../engine/checks.ts"
import * as checkvm from "../engine/checkvm.ts"
import { pastRequest, pastRequests } from "../engine/past-requests.ts"
import * as schedules from "../engine/schedules.ts"
import * as subagents from "../engine/subagents.ts"
import { sessionDetail } from "../engine/views.ts"
import { ApiError, forbidden, invalid, notFound, unauthorized } from "../errors.ts"
import * as llm from "../llm/index.ts"
import * as presets from "../llm/presets.ts"
import { acceptTerms, changeRelaySettings, turnRelay } from "../relay/admin.ts"
import { caaRecords } from "../relay/caa.ts"
import type { Stream } from "../runtime.ts"
import * as services from "../services/services.ts"
import { addSshKey, removeSshKey } from "../ssh/keys.ts"
import { resetShellHome, stopShellFromConsole } from "../ssh/shells.ts"
import { mintTicket, originOf, siteViewer } from "../web/auth.ts"
import * as sites from "../web/sites.ts"
import { buildSnapshot } from "./snapshot.ts"

type Env = { Variables: { user: UserRow; sessionHash: string } }
type C = Context<Env>

export function contentSecurityPolicy(baseUrl: string): string {
  const url = new URL(baseUrl)
  const ws = `${url.protocol === "https:" ? "wss" : "ws"}://${url.host}`
  return `default-src 'self'; connect-src 'self' ${ws}; img-src 'self' data: blob:; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`
}

function describeDevice(userAgent = ""): string {
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : ""
  const os = /Android/.test(userAgent)
    ? "Android"
    : /iPhone|iPad/.test(userAgent)
      ? "iOS"
      : /Mac OS X/.test(userAgent)
        ? "macOS"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Linux/.test(userAgent)
            ? "Linux"
            : ""
  return browser && os ? `${browser} on ${os}` : browser || os || userAgent.slice(0, 64) || "Unknown device"
}

const INLINE_IMAGES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" }
const VIEW_MAX_BYTES = 1024 * 1024
const UNTRUSTED_CSP = "sandbox; default-src 'none'"

function sendFile(c: C, fd: number, opts: { type: string; attachment?: string; maxBytes?: number; signal?: AbortSignal; onClose?: () => void }): Response {
  const { size } = fstatSync(fd)
  const length = Math.min(size, opts.maxBytes ?? size)
  c.header("Content-Type", opts.type)
  c.header("Content-Length", String(length))
  c.header("Content-Security-Policy", UNTRUSTED_CSP)
  if (length < size) c.header("X-Hortus-Truncated", "1")
  if (opts.attachment !== undefined) c.header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(opts.attachment)}`)
  if (length === 0 || c.req.method === "HEAD") {
    closeSync(fd)
    opts.onClose?.()
    return c.body(null)
  }
  const whole = async function* () {
    let sent = 0
    for await (const chunk of createReadStream("", { fd, start: 0, end: length - 1, autoClose: true, signal: opts.signal })) {
      sent += (chunk as Buffer).length
      yield chunk as Buffer
    }
    if (sent < length) throw new Error("the file became shorter while it was being sent")
  }
  const stream = Readable.from(whole())
  if (opts.onClose) stream.once("close", opts.onClose)
  return c.body(Readable.toWeb(stream) as ReadableStream)
}

const stopsSubagents = (c: C) => c.req.query("cancel_subagents") === "true"

const LARGE_BODY_ROUTE = /^\/api\/(data-sources\/[^/]+\/documents|workspaces\/[^/]+\/uploads)$/

const refuse = (result: { success: boolean; error?: { issues: readonly z.core.$ZodIssue[] } }) => {
  if (result.success) return
  const issue = result.error?.issues[0]
  throw invalid(!issue ? "Invalid request." : issue.code === "custom" ? issue.message : `${issue.path.join(".") || "request"}: ${issue.message}`)
}

const params = <T extends z.ZodType>(s: T) => zValidator("query", s, refuse)

const body = <T extends z.ZodType>(s: T) => {
  const validate = zValidator("json", s, refuse)
  return ((c, next) => {
    if (!/^application\/([\w.-]+\+)?json\b/i.test(c.req.header("content-type") ?? ""))
      throw new ApiError(415, "not_json", "Send the request body as JSON (Content-Type: application/json).")
    return validate(c, next)
  }) as typeof validate
}

const socketOf = (c: C) => (c.env as HttpBindings | undefined)?.incoming.socket

export function createApp(ctx: Ctx, webDist?: string) {
  const app = new Hono<Env>()
  const base = () => new URL(ctx.config.console.base_url)
  const cookieName = () => auth.sessionCookieName(ctx)

  let proxyWarned = false
  function clientMeta(c: C): auth.ClientMeta {
    const { tls, trust_proxy } = ctx.config.console
    const socket = socketOf(c)
    const forwarded = c.req.header("x-forwarded-for")
    const address = auth.clientAddress(ctx, socket, forwarded)
    const peer = socket?.remoteAddress
    const local = !!peer && ipaddr.isValid(peer) && ipaddr.process(peer).range() === "loopback"
    if (forwarded && !visitOf(socket) && !auth.trustsProxy(ctx) && !proxyWarned && (trust_proxy || local)) {
      proxyWarned = true
      const why = trust_proxy
        ? `console.trust_proxy is on but is being ignored, because ${tls ? "hortusd serves TLS itself" : "console.listen is not a loopback address"} (a proxy is only trusted on this machine, in front of plain HTTP)`
        : "console.trust_proxy is off (set it to true in hortusd.json)"
      console.warn(`hortusd: requests arrive through a reverse proxy, but ${why}, so every visitor shares one address for sign-in limits.`)
    }
    return { address, device: describeDevice(c.req.header("user-agent")) }
  }

  const setSessionCookie = (c: C, token: string) =>
    setCookie(c, cookieName(), token, { httpOnly: true, secure: base().protocol === "https:", sameSite: "Lax", path: "/", maxAge: 30 * 24 * 3600 })
  function startSession(c: C, token: string) {
    setSessionCookie(c, token)
    return c.json({ ok: true })
  }

  const endStreams = (sessionHash: string) => ctx.runtime.closeStreams((s) => s.sessionHash === sessionHash)

  app.use(async (c, next) => {
    await next()
    if (!c.res.headers.has("Content-Security-Policy")) c.header("Content-Security-Policy", contentSecurityPolicy(ctx.config.console.base_url))
    c.header("Referrer-Policy", "no-referrer")
    c.header("X-Content-Type-Options", "nosniff")
  })

  app.onError((e, c) => {
    if (e instanceof ApiError) {
      if (e.status === 503) c.header("Retry-After", "10")
      if (e.code === "too_many_searches") c.header("Retry-After", "1")
      return c.json<ApiErrorBody>({ error: { code: e.code, message: e.message, details: e.details } }, e.status as 400)
    }
    if (e instanceof HTTPException) {
      return c.json<ApiErrorBody>(
        { error: { code: e.status === 400 ? "invalid" : "http_error", message: e.message || "The request could not be processed." } },
        e.status,
      )
    }
    console.error(e)
    return c.json<ApiErrorBody>({ error: { code: "internal", message: "Something went wrong on the server." } }, 500)
  })

  const defaultLimit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: () => {
      throw new ApiError(413, "request_too_large", "That request is too large.")
    },
  })
  app.use("/api/*", (c, next) => (LARGE_BODY_ROUTE.test(c.req.path) ? next() : defaultLimit(c, next)))

  const pushLimit = bodyLimit({
    maxSize: 48 * 1024 * 1024,
    onError: () => {
      throw new ApiError(413, "document_too_large", "That request is too large.")
    },
  })
  app.use("/api/data-sources/:id/documents", async (c, next) => {
    dataSources.dataSourceForToken(ctx, c.req.param("id"), c.req.header("authorization"))
    await next()
  })
  app.post("/api/data-sources/:id/documents", pushLimit, body(schema.pushDocumentBody), async (c) => {
    const dataSource = dataSources.dataSourceForToken(ctx, c.req.param("id"), c.req.header("authorization"))
    const doc = c.req.valid("json")
    await dataSources.upsertDocumentAsync(ctx, dataSource, {
      docId: doc.doc_id,
      title: doc.title,
      author: doc.author,
      ts: doc.ts,
      integrity: doc.integrity,
      body: doc.body,
      metadata: doc.metadata,
      attachments: doc.attachments?.map((a) => ({ filename: a.filename, mimeType: a.mime_type, data: Buffer.from(a.content_base64, "base64") })),
    })
    return c.json({ ok: true })
  })
  app.delete("/api/data-sources/:id/documents/:docId{.+}", (c) => {
    const dataSource = dataSources.dataSourceForToken(ctx, c.req.param("id"), c.req.header("authorization"))
    if (!dataSources.deleteDocument(ctx, dataSource.id, c.req.param("docId").trim())) throw notFound("Document")
    return c.json({ ok: true })
  })

  const hookLimit = bodyLimit({ maxSize: 1024 * 1024 })
  const hook = (c: C, result: { status: 200 | 401; body: object; work?: Promise<unknown> }) => {
    void result.work?.catch((error: Error) => console.error(`hortusd: chat trigger failed: ${error.message}`))
    return c.json(result.body, result.status)
  }
  app.post("/api/hooks/slack", hookLimit, async (c) =>
    hook(
      c,
      triggers.slackWebhook(ctx, await c.req.text(), { timestamp: c.req.header("x-slack-request-timestamp"), signature: c.req.header("x-slack-signature") }),
    ),
  )
  app.post("/api/hooks/github", hookLimit, async (c) =>
    hook(c, triggers.githubWebhook(ctx, await c.req.text(), { event: c.req.header("x-github-event"), signature: c.req.header("x-hub-signature-256") })),
  )

  app.use("/api/*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      const fetchSite = c.req.header("sec-fetch-site")
      const host = c.req.header("host")
      const origin = c.req.header("origin")
      if (origin && origin !== base().origin && fetchSite === "same-origin") {
        throw forbidden(
          `This Console was opened at ${origin}, but console.base_url is ${base().origin}. Open ${base().origin}, or change console.base_url in hortusd.json.`,
        )
      }
      const crossSite = origin !== base().origin || (fetchSite !== undefined && fetchSite !== "same-origin") || c.req.header("x-hortus") !== "1"
      if (crossSite) throw forbidden("Cross-site request blocked.")
      if (host !== base().host)
        throw forbidden(
          `This request's Host (${host ?? "none"}) doesn't match console.base_url (${base().host}). If hortus is behind a reverse proxy, make it pass the original Host header.`,
        )
    }
    c.header("Cache-Control", "no-store")
    await next()
  })

  const currentSession = (c: C) => {
    const token = getCookie(c, cookieName())
    const session = token ? auth.authenticate(ctx, token) : undefined
    if (session?.renewed) setSessionCookie(c, token!)
    return session
  }
  app.get("/api/auth/state", (c) => c.json({ initialized: !!ctx.db.get("SELECT 1 FROM users"), authenticated: !!currentSession(c) }))
  app.post("/api/auth/login", body(schema.loginBody), async (c) => startSession(c, await auth.login(ctx, { ...c.req.valid("json"), ...clientMeta(c) })))
  app.post("/api/auth/enroll/passkey-options", body(schema.enrollOptionsBody), async (c) =>
    c.json(await auth.enrollPasskeyOptions(ctx, { ...c.req.valid("json"), ...clientMeta(c) })),
  )
  app.post("/api/auth/enroll", body(schema.enrollBody), async (c) => startSession(c, await auth.enroll(ctx, { ...c.req.valid("json"), ...clientMeta(c) })))
  app.post("/api/auth/passkey/options", async (c) => c.json(await auth.passkeyLoginOptions(ctx, clientMeta(c))))
  app.post("/api/auth/passkey/login", body(schema.passkeyLoginBody), async (c) =>
    startSession(c, await auth.passkeyLogin(ctx, { ...c.req.valid("json"), ...clientMeta(c) })),
  )

  app.get("/auth/web", (c) => {
    c.header("Cache-Control", "no-store")
    c.header("Referrer-Policy", "no-referrer")
    const site = sites.getSite(ctx, c.req.query("site") ?? "")
    if (!ctx.config.web.base_domain || !site || !site.enabled || site.visibility !== "private" || !getWorkspace(ctx, site.workspace_id)) {
      return c.text("There is no web app at this address, or it is turned off.", 404)
    }
    const returnTo = validReturnTo(c.req.query("return_to"), originOf(ctx, site))
    const session = currentSession(c)
    if (!session) return c.redirect(`/login?${new URLSearchParams({ next: `/auth/web?${new URLSearchParams({ site: site.id, return_to: returnTo })}` })}`, 302)
    if (!siteViewer(ctx, session.sessionHash, site))
      return c.text("You can't open this app, because you are not a member of its workspace. Ask a Workspace Admin to add you.", 403)
    const ticket = mintTicket(ctx, { sessionHash: session.sessionHash, userId: session.user.id, siteId: site.id, epoch: site.sign_in_epoch, returnTo })
    return c.redirect(`${originOf(ctx, site)}/__hortus_auth/callback?${new URLSearchParams({ ticket, return_to: returnTo })}`, 302)
  })

  app.use("/api/*", async (c, next) => {
    const session = currentSession(c)
    if (!session) throw unauthorized()
    c.set("user", session.user)
    c.set("sessionHash", session.sessionHash)
    await next()
  })

  app.post("/api/auth/logout", (c) => {
    auth.logout(ctx, c.var.sessionHash, c.var.user.id)
    endStreams(c.var.sessionHash)
    deleteCookie(c, cookieName(), { path: "/", secure: base().protocol === "https:" })
    return c.json({ ok: true })
  })

  app.use("/api/search/*", async (c, next) => {
    if (!["", "same-origin", "none"].includes(c.req.header("sec-fetch-site")?.toLowerCase() ?? "")) throw forbidden("Cross-site request blocked.")
    if (c.req.path !== "/api/search/attachment" && c.req.header("x-hortus") !== "1") throw forbidden("Cross-site request blocked.")
    c.header("Cross-Origin-Resource-Policy", "same-origin")
    await next()
  })
  app.get("/api/search", params(schema.searchParams), async (c) => {
    const query = c.req.valid("query")
    const visitor = { userId: c.var.user.id, sessionHash: c.var.sessionHash }
    const request = await admitSearch(ctx, visitor, query.workspace_id)
    const closed = c.req.raw.signal
    try {
      return c.json(await paletteSearch(ctx, visitor, query, AbortSignal.any([closed, request.abort.signal])))
    } catch (e) {
      if (closed.aborted) return c.body(null)
      throw e
    } finally {
      ctx.runtime.searchRequests.delete(request)
    }
  })
  app.get("/api/search/document", params(schema.searchDocumentParams), (c) => c.json(previewDocument(ctx, c.var.user.id, c.req.valid("query"))))
  app.get("/api/search/attachment", params(schema.searchAttachmentParams), (c) => {
    const query = c.req.valid("query")
    const { fd, filename } = openAttachment(ctx, c.var.user.id, query)
    const request = track(ctx, {
      userId: c.var.user.id,
      sessionHash: c.var.sessionHash,
      attachment: { dataSourceId: query.data_source_id, docId: query.doc_id, attachmentId: query.attachment_id },
    })
    return sendFile(c, fd, {
      type: "application/octet-stream",
      attachment: filename,
      signal: request.abort.signal,
      onClose: () => ctx.runtime.searchRequests.delete(request),
    })
  })

  app.get("/api/snapshot", (c) => c.json(buildSnapshot(ctx, c.var.user, c.var.sessionHash, !!visitOf(socketOf(c)))))

  app.get("/api/events", (c) => {
    if (c.req.method === "HEAD") return c.body(null)
    const { user, sessionHash } = c.var
    return streamSSE(c, (stream) => {
      return new Promise<void>((resolve) => {
        const ping = setInterval(() => void stream.writeSSE({ event: "ping", data: "" }), 25_000)
        const end = () => {
          clearInterval(ping)
          ctx.runtime.streams.delete(entry)
          resolve()
        }
        const entry: Stream = {
          userId: user.id,
          sessionHash,
          send: (event, data) => void stream.writeSSE({ event, data: JSON.stringify(data) }),
          close: end,
        }
        ctx.runtime.streams.add(entry)
        stream.onAbort(end)
        void stream.writeSSE({ event: "ready", data: "{}" })
      })
    })
  })

  app.put("/api/me/password", body(schema.passwordBody), async (c) => {
    await auth.setPassword(ctx, c.var.user, { ...c.req.valid("json"), keepSessionHash: c.var.sessionHash })
    ctx.runtime.closeStreams((s) => s.userId === c.var.user.id && s.sessionHash !== c.var.sessionHash)
    return c.json({ ok: true })
  })
  app.delete("/api/me/password", body(schema.removePasswordBody), async (c) => {
    await auth.removePassword(ctx, c.var.user, { ...c.req.valid("json"), sessionHash: c.var.sessionHash })
    return c.json({ ok: true })
  })
  app.post("/api/me/passkeys/options", async (c) => c.json(await auth.passkeyRegistrationOptions(ctx, c.var.user, c.var.sessionHash)))
  app.post("/api/me/passkeys", body(schema.addPasskeyBody), async (c) => {
    await auth.addPasskey(ctx, c.var.user, { ...c.req.valid("json"), sessionHash: c.var.sessionHash })
    return c.json({ ok: true })
  })
  app.patch(
    "/api/me/passkeys/:id",
    body(schema.renamePasskeyBody),
    (c) => (auth.renamePasskey(ctx, c.var.user, c.req.param("id"), c.req.valid("json").device), c.json({ ok: true })),
  )
  app.delete("/api/me/passkeys/:id", (c) => (auth.removePasskey(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.put("/api/me/custom-instructions", body(schema.customInstructionsBody), (c) => {
    library.setMyInstructions(ctx, c.var.user, c.req.valid("json").text)
    return c.json({ ok: true })
  })
  app.get("/api/me/skills/:id", (c) => c.json(library.mySkill(ctx, c.var.user, c.req.param("id"))))
  app.post("/api/me/skills", body(schema.personalSkillBody), (c) => c.json({ id: library.createSkill(ctx, c.var.user, c.req.valid("json")) }))
  app.put("/api/me/skills/:id", body(schema.personalSkillBody), (c) => {
    library.updateSkill(ctx, c.var.user, c.req.param("id"), c.req.valid("json"))
    return c.json({ ok: true })
  })
  app.delete("/api/me/skills/:id", (c) => (library.deleteSkill(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/me/ssh-keys", body(schema.sshKeyBody), (c) => c.json({ id: addSshKey(ctx, c.var.user, c.var.sessionHash, c.req.valid("json")) }))
  app.delete("/api/ssh-keys/:id", (c) => (removeSshKey(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.delete("/api/me/console-sessions/:id", (c) => {
    auth.revokeConsoleSession(ctx, c.var.user, c.req.param("id"))
    return c.json({ ok: true })
  })
  app.post("/api/me/console-sessions/revoke-others", (c) => {
    auth.revokeOtherConsoleSessions(ctx, c.var.user, c.var.sessionHash)
    ctx.runtime.closeStreams((s) => s.userId === c.var.user.id && s.sessionHash !== c.var.sessionHash)
    return c.json({ ok: true })
  })
  app.post(
    "/api/notifications/read",
    body(schema.notificationsReadBody),
    (c) => (markNotificationsRead(ctx, c.var.user, c.req.valid("json")), c.json({ ok: true })),
  )

  app.patch("/api/users/:id", body(schema.userPatchBody), (c) => {
    const patch = c.req.valid("json")
    if (patch.role === undefined && patch.disabled === undefined) throw invalid("Nothing to change.")
    ctx.db.tx(() => {
      if (patch.role !== undefined) users.setUserRole(ctx, c.var.user, c.req.param("id"), patch.role)
      if (patch.disabled !== undefined) users.setUserDisabled(ctx, c.var.user, c.req.param("id"), patch.disabled)
    })
    return c.json({ ok: true })
  })
  app.post("/api/users/:id/reset-password", async (c) => c.json({ password: await auth.resetPassword(ctx, c.var.user, c.req.param("id")) }))
  app.put("/api/users/:id/external-ids/:platform", body(schema.externalIdBody), (c) => {
    const platform = c.req.param("platform")
    if (!["slack", "discord", "github"].includes(platform)) throw notFound("Platform")
    users.setExternalId(ctx, c.var.user, c.req.param("id"), platform as Platform, c.req.valid("json").externalId)
    return c.json({ ok: true })
  })
  app.post("/api/invites", body(schema.inviteBody), (c) => c.json(users.createInvite(ctx, c.var.user, c.req.valid("json"))))
  app.delete("/api/invites/:id", (c) => (users.revokeInvite(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))

  app.post("/api/groups", body(schema.groupBody), (c) => c.json({ id: groups.createGroup(ctx, c.var.user, c.req.valid("json").name) }))
  app.patch(
    "/api/groups/:id",
    body(schema.groupBody),
    (c) => (groups.renameGroup(ctx, c.var.user, c.req.param("id"), c.req.valid("json").name), c.json({ ok: true })),
  )
  app.delete("/api/groups/:id", (c) => (groups.deleteGroup(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.put("/api/groups/:id/members/:userId", body(schema.groupMemberBody), (c) => {
    groups.setGroupMember(ctx, c.var.user, c.req.param("id"), c.req.param("userId"), c.req.valid("json").isAdmin)
    return c.json({ ok: true })
  })
  app.delete(
    "/api/groups/:id/members/:userId",
    (c) => (groups.removeGroupMember(ctx, c.var.user, c.req.param("id"), c.req.param("userId")), c.json({ ok: true })),
  )

  app.post("/api/workspaces", body(schema.workspaceBody), (c) => c.json({ id: workspaces.createWorkspace(ctx, c.var.user, c.req.valid("json")) }))
  app.patch(
    "/api/workspaces/:id",
    body(schema.workspacePatchBody),
    (c) => (workspaces.updateWorkspace(ctx, c.var.user, c.req.param("id"), c.req.valid("json")), c.json({ ok: true })),
  )
  app.delete("/api/workspaces/:id", async (c) => (await workspaces.deleteWorkspace(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))

  const subPath = (c: C, prefix: string) => {
    const marker = `/${prefix}`
    const raw = c.req.path.slice(c.req.path.indexOf(marker, "/api/workspaces/".length) + marker.length)
    try {
      return decodeURIComponent(raw)
    } catch {
      throw invalid("That path is not valid.")
    }
  }
  app.get("/api/workspaces/:id/files/*", (c) => {
    const opened = files.openWorkspacePath(ctx, c.var.user, c.req.param("id"), subPath(c, "files"))
    if (opened.kind === "dir") return c.json(opened.listing)
    return sendFile(c, opened.fd, { type: INLINE_IMAGES[extname(opened.name).toLowerCase()] ?? "text/plain; charset=utf-8", maxBytes: VIEW_MAX_BYTES })
  })
  app.get("/api/workspaces/:id/download/*", (c) => {
    const opened = files.openWorkspacePath(ctx, c.var.user, c.req.param("id"), subPath(c, "download"))
    if (opened.kind === "dir") throw invalid("Folders can't be downloaded. Pick a file.")
    return sendFile(c, opened.fd, { type: "application/octet-stream", attachment: opened.name })
  })
  app.delete(
    "/api/workspaces/:id/files/*",
    async (c) => (await files.deleteWorkspacePath(ctx, c.var.user, c.req.param("id"), subPath(c, "files")), c.json({ ok: true })),
  )
  app.post("/api/workspaces/:id/cache/clear", async (c) => (await files.clearCache(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.get("/api/workspaces/:id/usage", async (c) => {
    const w = accessibleWorkspace(ctx, c.var.user, c.req.param("id"))
    const { shellHomes, ...usage } = await workspaceUsage(ctx, w)
    const admin = isWorkspaceAdmin(ctx, c.var.user.id, w)
    const homes = Object.entries(shellHomes).filter(([userId]) => admin || userId === c.var.user.id)
    return c.json<DiskUsage>({ ...usage, shellHomes: homes.map(([userId, bytes]) => ({ userId, bytes })), quotaBytes: w.quota_mb * 1024 * 1024 })
  })
  app.post("/api/workspaces/:id/services", body(schema.serviceBody), async (c) =>
    c.json({ id: await services.createService(ctx, c.var.user, c.req.param("id"), c.req.valid("json")) }),
  )
  app.post("/api/workspaces/:id/services/images/prune", async (c) => c.json({ freedBytes: await services.pruneImages(ctx, c.var.user, c.req.param("id")) }))
  app.post(
    "/api/workspaces/:id/services/disk/reset",
    async (c) => (await services.resetServicesDisk(ctx, c.var.user, c.req.param("id"), c.req.query("force") === "true"), c.json({ ok: true })),
  )
  app.put("/api/workspaces/:id/services/:sid", body(schema.serviceBody), async (c) => {
    await services.updateService(ctx, c.var.user, c.req.param("id"), c.req.param("sid"), c.req.valid("json"))
    return c.json({ ok: true })
  })
  app.delete(
    "/api/workspaces/:id/services/:sid",
    async (c) => (await services.deleteService(ctx, c.var.user, c.req.param("id"), c.req.param("sid")), c.json({ ok: true })),
  )
  app.post("/api/workspaces/:id/services/:sid/enabled", body(schema.serviceEnabledBody), async (c) => {
    await services.setServiceEnabled(ctx, c.var.user, c.req.param("id"), c.req.param("sid"), c.req.valid("json").enabled)
    return c.json({ ok: true })
  })
  app.post("/api/workspaces/:id/services/:sid/restart", async (c) =>
    c.json(await services.restartService(ctx, c.var.user, c.req.param("id"), c.req.param("sid"), c.req.raw.signal)),
  )
  app.post(
    "/api/workspaces/:id/services/:sid/pull",
    async (c) => (await services.updateServiceImage(ctx, c.var.user, c.req.param("id"), c.req.param("sid")), c.json({ ok: true })),
  )
  app.get("/api/workspaces/:id/services/:sid/logs", (c) =>
    c.json(services.serviceLogs(ctx, c.var.user, c.req.param("id"), c.req.param("sid"), Number(c.req.query("after") ?? 0) || 0)),
  )
  app.delete(
    "/api/workspaces/:id/volumes/:vid",
    async (c) => (await services.deleteVolume(ctx, c.var.user, c.req.param("id"), c.req.param("vid")), c.json({ ok: true })),
  )
  app.post(
    "/api/workspaces/:id/service-sandbox/start",
    async (c) => (await services.startServiceSandbox(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })),
  )
  app.post(
    "/api/workspaces/:id/service-sandbox/stop",
    async (c) => (await services.stopServiceSandbox(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })),
  )
  app.post(
    "/api/workspaces/:id/service-sandbox/reboot",
    async (c) => (await services.rebootServiceSandbox(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })),
  )
  app.get("/api/admin/oci-cache/status", (c) => {
    requireSysAdmin(ctx, c.var.user)
    return c.json(imageCacheOf(ctx).status())
  })
  app.post("/api/admin/oci-cache/purge", (c) => {
    requireSysAdmin(ctx, c.var.user)
    return c.json({ freedBytes: imageCacheOf(ctx).purge() })
  })
  app.post("/api/workspaces/:id/web-sites", body(schema.webSiteBody), async (c) =>
    c.json({ id: await sites.createSite(ctx, c.var.user, c.req.param("id"), c.req.valid("json")) }),
  )
  app.put(
    "/api/web-sites/:id",
    body(schema.webSiteBody),
    async (c) => (await sites.updateSite(ctx, c.var.user, c.req.param("id"), c.req.valid("json")), c.json({ ok: true })),
  )
  app.post("/api/web-sites/:id/enabled", body(schema.webSiteEnabledBody), async (c) => {
    const { enabled, swapSiteId } = c.req.valid("json")
    await sites.setSiteEnabled(ctx, c.var.user, c.req.param("id"), enabled, swapSiteId)
    return c.json({ ok: true })
  })
  app.delete("/api/web-sites/:id", (c) => (sites.deleteSite(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/web-sites/:id/restart", async (c) => c.json({ state: await sites.restartSite(ctx, c.var.user, c.req.param("id")) }))
  app.post("/api/web-sites/:id/purge-cache", body(schema.purgeCacheBody), async (c) => {
    await sites.purgeSiteCache(ctx, c.var.user, c.req.param("id"), c.req.valid("json").prefixes)
    return c.json({ ok: true })
  })
  app.get("/api/web-sites/:id/domain-records", (c) =>
    c.json(sites.recordsFor(ctx, c.var.user, c.req.param("id"), c.req.query("domain") ?? "", c.req.query("www") === "true")),
  )
  app.put("/api/web-sites/:id/domain", body(schema.siteDomainBody), (c) => {
    sites.setSiteDomain(ctx, c.var.user, c.req.param("id"), c.req.valid("json"))
    return c.json({ ok: true })
  })
  app.delete("/api/web-sites/:id/domain", (c) => (sites.removeSiteDomain(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/web-sites/:id/domain/pause", (c) => (sites.pauseSiteDomain(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/web-sites/:id/domain/resume", (c) => (sites.resumeSiteDomain(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/web-sites/:id/domain/check", async (c) => (await sites.checkSiteDomain(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/web-sites/:id/domain/cloudflare/preview", body(schema.cloudflarePreviewBody), async (c) =>
    c.json(await sites.previewCloudflare(ctx, c.var.user, c.req.param("id"), c.req.valid("json").token)),
  )
  app.post("/api/web-sites/:id/domain/cloudflare/apply", body(schema.cloudflareApplyBody), async (c) =>
    c.json(await sites.applyCloudflare(ctx, c.var.user, c.req.param("id"), c.req.valid("json"))),
  )
  app.get("/api/web-sites/:id/logs", (c) => c.json(sites.siteLogs(ctx, c.var.user, c.req.param("id"), Number(c.req.query("after") ?? 0) || 0)))
  app.post("/api/workspaces/:id/web-sandbox/start", async (c) => (await sites.startWebSandbox(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/workspaces/:id/web-sandbox/stop", async (c) => (await sites.stopWebSandbox(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/workspaces/:id/web-sandbox/reboot", async (c) => (await sites.rebootWebSandbox(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.delete(
    "/api/workspaces/:id/shells/:userId",
    (c) => (stopShellFromConsole(ctx, c.var.user, c.req.param("id"), c.req.param("userId")), c.json({ ok: true })),
  )
  app.post("/api/workspaces/:id/shell/home/reset", body(schema.resetShellHomeBody), async (c) => {
    await resetShellHome(ctx, c.var.user, c.req.param("id"), { userId: c.req.valid("json").userId, disconnect: c.req.query("disconnect") === "true" })
    return c.json({ ok: true })
  })
  for (const kind of ["status", "diff"] as const) {
    app.get(`/api/workspaces/:id/git/${kind}`, async (c) => c.json(await gitInspect(ctx, c.var.user, c.req.param("id"), c.req.query("repo") ?? ".", kind)))
  }

  app.post(
    "/api/workspaces/:id/uploads",
    (c, next) =>
      bodyLimit({
        maxSize: ctx.config.workspaces.max_upload_mb * 1024 * 1024 + 64 * 1024,
        onError: () => {
          throw new ApiError(413, "upload_too_large", `Files can be up to ${ctx.config.workspaces.max_upload_mb} MB.`)
        },
      })(c, next),
    async (c) => {
      accessibleWorkspace(ctx, c.var.user, c.req.param("id"))
      const file = (await c.req.parseBody()).file
      if (!(file instanceof File)) throw invalid('Attach a file in the "file" field.')
      const data = Buffer.from(await file.arrayBuffer())
      return c.json({ id: await uploads.createUpload(ctx, c.var.user, c.req.param("id"), { filename: file.name, mimeType: file.type, data }) })
    },
  )
  app.get("/api/workspaces/:id/uploads/:uploadId", (c) => {
    const { fd, row } = uploads.openUpload(ctx, c.var.user, c.req.param("id"), c.req.param("uploadId"))
    return sendFile(c, fd, { type: "application/octet-stream", attachment: row.filename })
  })
  app.delete("/api/workspaces/:id/uploads/:uploadId", (c) => {
    uploads.deleteUpload(ctx, c.var.user, c.req.param("id"), c.req.param("uploadId"))
    return c.json({ ok: true })
  })

  app.get("/api/workspaces/:id/folders", async (c) => c.json({ folders: await library.workspaceFolders(ctx, c.var.user, c.req.param("id")) }))
  app.get("/api/workspaces/:id/skills", async (c) =>
    c.json(
      await library.workspaceSkills(ctx, c.var.user, c.req.param("id"), {
        cwd: c.req.query("cwd"),
        q: c.req.query("q"),
        diagnostics: c.req.query("diagnostics") === "true",
      }),
    ),
  )
  app.post("/api/workspaces/:id/sessions", body(schema.createSessionBody), async (c) =>
    c.json({ id: await sessions.startSession(ctx, c.var.user, c.req.param("id"), c.req.valid("json")) }),
  )
  app.get("/api/sessions/:id", (c) => c.json(sessionDetail(ctx, c.var.user, c.req.param("id"), Number(c.req.query("after") ?? 0))))
  app.patch(
    "/api/sessions/:id",
    body(schema.sessionPatchBody),
    (c) => (sessions.renameSession(ctx, c.var.user, c.req.param("id"), c.req.valid("json").title), c.json({ ok: true })),
  )
  app.post("/api/sessions/:id/messages", body(schema.messageBody), async (c) =>
    c.json(await sessions.postMessage(ctx, c.var.user, c.req.param("id"), c.req.valid("json"), stopsSubagents(c))),
  )
  app.delete("/api/sessions/:id/pending-messages/:messageId", (c) =>
    c.json(sessions.takePendingMessage(ctx, c.var.user, c.req.param("id"), c.req.param("messageId"))),
  )
  app.post("/api/sessions/:id/pending-messages/:messageId/send-now", (c) =>
    c.json(sessions.sendPendingNow(ctx, c.var.user, c.req.param("id"), c.req.param("messageId"))),
  )
  app.post("/api/sessions/:id/interrupt", (c) => (sessions.interruptSession(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/sessions/:id/close", (c) => (sessions.closeSession(ctx, c.var.user, c.req.param("id"), stopsSubagents(c)), c.json({ ok: true })))
  app.post("/api/sessions/:id/abort", (c) => (sessions.abortByUser(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post(
    "/api/sessions/:id/compact",
    async (c) => (await sessions.compactByUser(ctx, c.var.user, c.req.param("id"), stopsSubagents(c)), c.json({ ok: true })),
  )
  app.post("/api/sessions/:id/enter-execution", body(schema.enterExecutionBody), async (c) => {
    await sessions.enterExecution(ctx, c.var.user, c.req.param("id"), c.req.valid("json"), stopsSubagents(c))
    return c.json({ ok: true })
  })
  app.post("/api/sessions/:id/credentials", body(schema.addSessionCredentialBody), (c) => {
    sessions.addCredential(ctx, c.var.user, c.req.param("id"), c.req.valid("json").credentialId, stopsSubagents(c))
    return c.json({ ok: true })
  })
  app.post("/api/sessions/:id/mcp-servers", body(schema.addSessionMcpServerBody), (c) => {
    sessions.addMcpServer(ctx, c.var.user, c.req.param("id"), c.req.valid("json").mcpServerId, stopsSubagents(c))
    return c.json({ ok: true })
  })
  app.post("/api/sessions/:id/rollback", (c) => (sessions.rollbackByUser(ctx, c.var.user, c.req.param("id"), stopsSubagents(c)), c.json({ ok: true })))
  app.get("/api/sessions/:id/subagents/:runId", (c) => c.json(subagents.subagentEvents(ctx, c.var.user, c.req.param("id"), c.req.param("runId"))))
  app.post("/api/sessions/:id/subagents/stop", body(schema.stopSubagentsBody), (c) =>
    c.json(subagents.stopSubagents(ctx, c.var.user, c.req.param("id"), c.req.valid("json").runIds ?? null)),
  )
  app.post("/api/sessions/:id/subagents/detach", (c) => c.json(subagents.detachSubagents(ctx, c.var.user, c.req.param("id"))))
  app.post("/api/sessions/:id/subagents/deliver", (c) => c.json(subagents.deliverNow(ctx, c.var.user, c.req.param("id"))))
  app.post(
    "/api/sessions/:id/extend",
    body(schema.extendSessionBody),
    (c) => (sessions.extendSession(ctx, c.var.user, c.req.param("id"), c.req.valid("json").budgetUsd), c.json({ ok: true })),
  )
  app.put(
    "/api/sessions/:id/time-limit",
    body(schema.sessionTimeLimitBody),
    (c) => (sessions.setTimeLimit(ctx, c.var.user, c.req.param("id"), c.req.valid("json").minutes), c.json({ ok: true })),
  )
  app.post("/api/sessions/:id/follow-up", (c) => c.json({ id: sessions.followUp(ctx, c.var.user, c.req.param("id")) }))
  app.post("/api/workspaces/:id/schedules", body(schema.scheduleBody), (c) =>
    c.json({ id: schedules.createSchedule(ctx, c.var.user, c.req.param("id"), c.req.valid("json")) }),
  )
  app.put(
    "/api/workspaces/:id/schedules/:sid",
    body(schema.scheduleUpdateBody),
    (c) => (
      schedules.updateSchedule(ctx, c.var.user, c.req.param("id"), c.req.param("sid"), c.req.valid("json"), c.req.query("abort_active") === "true"),
      c.json({ ok: true })
    ),
  )
  app.get("/api/workspaces/:id/schedules/:sid/runs", (c) => c.json({ runs: checks.listRuns(ctx, c.var.user, c.req.param("id"), c.req.param("sid")) }))
  app.post("/api/workspaces/:id/schedules/:sid/check", body(schema.runCheckBody), async (c) =>
    c.json({ run: await checks.runCheckNow(ctx, c.var.user, c.req.param("id"), c.req.param("sid"), c.req.valid("json").dryRun) }),
  )
  app.post("/api/workspaces/:id/check-sandbox/stop", async (c) => (await checkvm.stopCheckVm(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/workspaces/:id/check-sandbox/restart", async (c) => (await checkvm.restartCheckVm(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.delete(
    "/api/workspaces/:id/schedules/:sid",
    (c) => (schedules.deleteSchedule(ctx, c.var.user, c.req.param("id"), c.req.param("sid"), c.req.query("abort_active") === "true"), c.json({ ok: true })),
  )
  app.get("/api/sessions/:id/blobs/:blobId", (c) => {
    const blob = sessions.openBlob(ctx, c.var.user, c.req.param("id"), c.req.param("blobId"))
    return sendFile(c, blob.fd, { type: blob.type })
  })
  app.get("/api/approvals", params(schema.requestSearchParams), (c) => c.json(pastRequests(ctx, c.var.user, c.req.valid("query"))))
  app.get("/api/approvals/:id", (c) => c.json(pastRequest(ctx, c.var.user, c.req.param("id"))))
  app.post("/api/approvals/:id/decide", body(schema.decideApprovalBody), async (c) => {
    await decideApproval(ctx, c.var.user, c.req.param("id"), c.req.valid("json"), c.req.query("abort_active") === "true")
    return c.json({ ok: true })
  })

  app.put("/api/admin/network", body(schema.networkBody), (c) => (egress.updateNetwork(ctx, c.var.user, c.req.valid("json")), c.json({ ok: true })))
  app.put(
    "/api/admin/limits",
    body(schema.adminLimitsBody),
    (c) => (egress.updateGlobalDailyUsd(ctx, c.var.user, c.req.valid("json").globalDailyUsd), c.json({ ok: true })),
  )
  app.put("/api/admin/paused", body(schema.pausedBody), (c) => (egress.setPaused(ctx, c.var.user, c.req.valid("json").paused), c.json({ ok: true })))
  app.get("/api/admin/data-source-search/status", (c) => {
    requireSysAdmin(ctx, c.var.user)
    return c.json(ctx.embeddings.status())
  })
  app.post("/api/admin/data-source-search/reindex", body(schema.dataSourceReindexBody), (c) => {
    requireSysAdmin(ctx, c.var.user)
    const { dataSourceId, mode } = c.req.valid("json")
    ctx.embeddings.enqueueReindex({ dataSourceId, mode })
    return c.json({ ok: true, queued: true }, 202)
  })
  app.use("/api/admin/relay/*", async (c, next) => {
    requireSysAdmin(ctx, c.var.user)
    await next()
  })
  app.put("/api/admin/relay/enabled", body(schema.relayEnabledBody), async (c) => c.json(await turnRelay(ctx, c.req.valid("json").enabled)))
  app.patch("/api/admin/relay/settings", body(schema.relaySettingsBody), async (c) => {
    await changeRelaySettings(ctx, c.req.valid("json"))
    return c.json({ ok: true })
  })
  app.get("/api/admin/relay/caa", async (c) => c.json(await caaRecords(ctx)))
  app.post("/api/admin/relay/terms", body(schema.relayTermsBody), (c) => (acceptTerms(ctx, c.req.valid("json").directoryUrl), c.json({ ok: true })))
  app.post("/api/admin/relay/certificates/retry", body(schema.relayCertificateBody), (c) => {
    ctx.runtime.relay!.retryCertificate(c.req.valid("json").name)
    return c.json({ ok: true })
  })
  app.post("/api/admin/relay/reconnect", (c) => (ctx.runtime.relay?.reconnect(), c.json({ ok: true })))
  app.post("/api/admin/providers", body(schema.createProviderBody), (c) => {
    const { name, ...rest } = c.req.valid("json")
    llm.setProvider(ctx, name, rest, { actor: c.var.user, createOnly: true })
    return c.json({ ok: true })
  })
  app.put("/api/admin/providers/:name", body(schema.providerBody), (c) => {
    llm.setProvider(ctx, c.req.param("name"), c.req.valid("json"), { actor: c.var.user })
    return c.json({ ok: true })
  })
  app.delete("/api/admin/providers/:name", (c) => {
    llm.deleteProvider(ctx, c.var.user, c.req.param("name"))
    return c.json({ ok: true })
  })
  app.get("/api/admin/providers/:name/models", async (c) => {
    try {
      return c.json({ models: await llm.listProviderModels(ctx, c.var.user, c.req.param("name"), c.req.raw.signal) })
    } catch (error) {
      if (c.req.raw.signal.aborted) return c.body(null, 204)
      throw error
    }
  })
  app.post("/api/admin/model-presets", body(schema.createModelPresetBody), (c) =>
    c.json({ id: presets.createModelPreset(ctx, c.var.user, c.req.valid("json")) }),
  )
  app.put("/api/admin/model-presets/:id", body(schema.modelPresetBody), (c) => {
    presets.updateModelPreset(ctx, c.var.user, c.req.param("id"), c.req.valid("json"))
    return c.json({ ok: true })
  })
  app.delete("/api/admin/model-presets/:id", (c) => (presets.deleteModelPreset(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.put("/api/admin/model-presets/:id/models/:role", body(schema.modelRoleBody), (c) => {
    presets.updateModelRole(ctx, c.var.user, c.req.param("id"), c.req.param("role"), c.req.valid("json"))
    return c.json({ ok: true })
  })
  app.delete(
    "/api/admin/model-presets/:id/models/:role",
    (c) => (presets.clearModelRole(ctx, c.var.user, c.req.param("id"), c.req.param("role")), c.json({ ok: true })),
  )
  app.put("/api/admin/default-model-preset", body(schema.defaultModelPresetBody), (c) => {
    presets.setDefaultModelPreset(ctx, c.var.user, c.req.valid("json").id)
    return c.json({ ok: true })
  })
  app.put("/api/workspaces/:id/model-preset", body(schema.workspaceModelPresetBody), (c) => {
    presets.setWorkspaceModelPreset(ctx, c.var.user, c.req.param("id"), c.req.valid("json").presetId)
    return c.json({ ok: true })
  })

  app.post("/api/integrations", body(schema.createIntegrationBody), (c) => c.json({ id: integrations.createIntegration(ctx, c.var.user, c.req.valid("json")) }))
  app.put(
    "/api/integrations/:id",
    body(schema.integrationBody),
    (c) => (integrations.updateIntegration(ctx, c.var.user, c.req.param("id"), c.req.valid("json")), c.json({ ok: true })),
  )
  app.delete("/api/integrations/:id", (c) => (integrations.deleteIntegration(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/data-sources", body(schema.createDataSourceBody), (c) => c.json(dataSources.createDataSource(ctx, c.var.user, c.req.valid("json"))))
  app.put(
    "/api/data-sources/:id",
    body(schema.dataSourceBody),
    (c) => (dataSources.updateDataSource(ctx, c.var.user, c.req.param("id"), c.req.valid("json")), c.json({ ok: true })),
  )
  app.delete("/api/data-sources/:id", (c) => (dataSources.deleteDataSource(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/data-sources/:id/token", (c) => c.json({ token: dataSources.rotateDataSourceToken(ctx, c.var.user, c.req.param("id")) }))
  app.post("/api/data-sources/:id/sync", async (c) => (await syncNow(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/trigger-channels", body(schema.triggerChannelBody), (c) => c.json({ id: triggers.createTrigger(ctx, c.var.user, c.req.valid("json")) }))
  app.put(
    "/api/trigger-channels/:id",
    body(schema.triggerChannelBody),
    (c) => (triggers.updateTrigger(ctx, c.var.user, c.req.param("id"), c.req.valid("json")), c.json({ ok: true })),
  )
  app.delete("/api/trigger-channels/:id", (c) => (triggers.deleteTrigger(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/notification-channels", body(schema.createNotificationChannelBody), (c) =>
    c.json({ id: channels.createChannel(ctx, c.var.user, c.req.valid("json")) }),
  )
  app.put(
    "/api/notification-channels/:id",
    body(schema.notificationChannelBody),
    (c) => (channels.updateChannel(ctx, c.var.user, c.req.param("id"), c.req.valid("json")), c.json({ ok: true })),
  )
  app.delete("/api/notification-channels/:id", (c) => (channels.deleteChannel(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))
  app.post("/api/notification-channels/:id/test", async (c) => (await channels.testChannel(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))

  const resourceKind = (c: C): ResourceKind => {
    const kind = c.req.param("kind")
    if (kind !== "data_source" && kind !== "credential" && kind !== "mcp_server") throw notFound("Resource kind")
    return kind
  }
  app.put("/api/workspaces/:id/resources/:kind/:rid", (c) => {
    resources.setResourceEnabled(ctx, c.var.user, c.req.param("id"), resourceKind(c), c.req.param("rid"), true)
    return c.json({ ok: true })
  })
  app.delete("/api/workspaces/:id/resources/:kind/:rid", (c) => {
    resources.setResourceEnabled(ctx, c.var.user, c.req.param("id"), resourceKind(c), c.req.param("rid"), false)
    return c.json({ ok: true })
  })

  const minimal = <T extends { storageState?: resources.StorageState; targetDomains: string[] }>(input: T): T =>
    input.storageState ? { ...input, storageState: resources.minimalState(input.storageState, input.targetDomains) } : input
  app.post("/api/credentials", body(schema.createCredentialBody), (c) =>
    c.json({ id: resources.createCredential(ctx, c.var.user, minimal(c.req.valid("json"))) }),
  )
  app.put(
    "/api/credentials/:id",
    body(schema.credentialBody),
    (c) => (resources.updateCredential(ctx, c.var.user, c.req.param("id"), minimal(c.req.valid("json"))), c.json({ ok: true })),
  )
  app.delete("/api/credentials/:id", (c) => (resources.deleteScoped(ctx, c.var.user, "credential", c.req.param("id")), c.json({ ok: true })))
  app.post("/api/mcp-servers", body(schema.createMcpServerBody), (c) => c.json({ id: resources.createMcpServer(ctx, c.var.user, c.req.valid("json")) }))
  app.put(
    "/api/mcp-servers/:id",
    body(schema.mcpServerBody),
    (c) => (resources.updateMcpServer(ctx, c.var.user, c.req.param("id"), c.req.valid("json")), c.json({ ok: true })),
  )
  app.delete("/api/mcp-servers/:id", (c) => (resources.deleteScoped(ctx, c.var.user, "mcp_server", c.req.param("id")), c.json({ ok: true })))

  app.post("/api/login-vms", body(schema.loginVmBody), async (c) => {
    const { startUrl, ...target } = c.req.valid("json")
    const vm = loginVms.startLoginVm(ctx, c.var.user, target, () => loginVms.bootLoginVm(ctx, target, startUrl))
    await vm.guest
    return c.json({ id: vm.id, expiresAt: new Date(vm.expiresAt).toISOString() })
  })
  app.post("/api/login-vms/:id/ticket", (c) => c.json({ ticket: loginVms.issueLoginVmTicket(ctx, c.var.user, c.req.param("id"), c.var.sessionHash) }))
  app.post("/api/login-vms/:id/preview", body(schema.loginVmPreviewBody), async (c) =>
    c.json(await loginVms.previewLoginVm(ctx, c.var.user, c.req.param("id"), c.req.valid("json").targetDomains)),
  )
  app.post("/api/login-vms/:id/save", body(schema.loginVmSaveBody), async (c) =>
    c.json({ credentialId: await loginVms.saveLoginVm(ctx, c.var.user, c.req.param("id"), c.req.valid("json")) }),
  )
  app.delete("/api/login-vms/:id", (c) => (loginVms.closeLoginVm(ctx, c.var.user, c.req.param("id")), c.json({ ok: true })))

  app.all("/api/*", () => {
    throw notFound("That endpoint")
  })

  if (webDist && existsSync(join(webDist, "index.html"))) {
    app.use("*", async (c, next) => {
      await next()
      c.header("Cache-Control", c.req.path.startsWith("/assets/") && c.res.ok ? "public, max-age=31536000, immutable" : "no-cache")
    })
    app.use("*", serveStatic({ root: webDist }))
    app.get("/assets/*", (c) => c.notFound())
    app.get("*", serveStatic({ root: webDist, path: "index.html" }))
  }

  return app
}
