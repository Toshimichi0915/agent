import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

import { createContext, type Ctx } from "../src/daemon/context.ts"
import { getUser, getWorkspace } from "../src/daemon/core/acl.ts"
import { createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { appendProcessLog } from "../src/daemon/core/process-logs.ts"
import { createCredential, setResourceEnabled } from "../src/daemon/core/resources.ts"
import { abortSession, appendEvent, createSession, getSession } from "../src/daemon/core/sessions.ts"
import { createWorkspace } from "../src/daemon/core/workspaces.ts"
import { newId, nowIso } from "../src/daemon/crypto.ts"
import { json } from "../src/daemon/db/index.ts"
import type { ApprovalKind, SessionRow, WorkspaceRow } from "../src/daemon/db/rows.ts"
import { settled, startEngine } from "../src/daemon/engine/run.ts"
import { createSchedule } from "../src/daemon/engine/schedules.ts"
import { createScrubber } from "../src/daemon/engine/scrub.ts"
import type { Llm, LlmReply } from "../src/daemon/llm/index.ts"
import { createService } from "../src/daemon/services/services.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { scheduleBody, serviceSpec } from "../src/shared/api.ts"
import type { ExecMethods } from "../src/shared/exec.ts"
import type { InstructionFile } from "../src/shared/model.ts"
import type { CaseTrace, CheckOutcome, EvalCase, EvalSuite, RubricItem } from "./cases/types.ts"
import { createWorkspaceGuest } from "./guest.ts"

const TMP_ROOT = resolve(import.meta.dirname, "../.tmp")
const DEFAULT_MAX_TURNS = 8
const DEFAULT_TIMEOUT_MS = 120_000

export type CaseRunStatus = "pass" | "fail" | "needs_review"

export type CaseRunResult = {
  caseId: string
  suite: EvalSuite
  title: string
  prompt: string
  modelName: string
  runIndex: number
  status: CaseRunStatus
  checks: CheckOutcome[]
  rubric: RubricItem[]
  trace: CaseTrace
  error?: string
}

function stubReply(text: string): LlmReply {
  return { content: [{ type: "text", text }], stopReason: "end_turn", tokensIn: 0, tokensOut: 0, usd: 0 }
}

function collectWorkspaceFiles(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const rel = relative(root, full).split(sep).join("/")
        try {
          out[rel] = readFileSync(full, "utf8")
        } catch {
          continue
        }
      }
    }
  }
  walk(root)
  return out
}

function seedWebSites(ctx: Ctx, w: WorkspaceRow, evalCase: EvalCase, vm: Vm, credentialIds: Map<string, string>): void {
  const sites = evalCase.webSites ?? []
  if (!sites.length) return
  const now = nowIso()
  const siteStates = new Map<string, { state: "running"; exitCode: null; signal: null }>()
  for (const site of sites) {
    const id = newId("ws")
    const subdomain = site.name.toLowerCase().replace(/[^a-z0-9-]/g, "-")
    ctx.db.run(
      `INSERT INTO workspace_web_sites (id, workspace_id, name, subdomain, command, port, cwd, visibility, credential_ids, enabled, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id,
      w.id,
      site.name,
      subdomain,
      site.command,
      site.port,
      site.cwd ?? ".",
      site.visibility ?? "private",
      JSON.stringify((site.credentials ?? []).map((name) => credentialIds.get(name))),
      now,
      now,
    )
    siteStates.set(id, { state: "running", exitCode: null, signal: null })
    const lines = (site.logs ?? []).map((text, idx) => ({
      seq: idx + 1,
      at: now,
      stream: "out" as const,
      text,
    }))
    ctx.runtime.siteLogs.set(id, {
      workspaceId: w.id,
      lines,
      bytes: lines.reduce((sum, l) => sum + Buffer.byteLength(l.text), 0),
      next: lines.length + 1,
      partial: { out: "", err: "" },
      privateEnv: false,
    })
  }
  let settle = () => {}
  const settledPromise = new Promise<void>((resolve) => (settle = resolve))
  settle()
  ctx.runtime.webVms.set(w.id, {
    workspaceId: w.id,
    status: "running",
    error: null,
    since: Date.now(),
    handle: { abort: new AbortController(), cancelled: false, vm, mux: null, slot: false, settled: settledPromise, settle },
    sites: siteStates,
    scrubber: createScrubber(),
    pushed: "eval",
    privateEnv: false,
    envCredentials: false,
    crashes: [],
    retry: null,
  })
}

export async function runCase(
  evalCase: EvalCase,
  opts: {
    modelName: string
    agentLlm: Llm
    runIndex?: number
    timeoutMs?: number
    signal?: AbortSignal
  },
): Promise<CaseRunResult> {
  mkdirSync(TMP_ROOT, { recursive: true })
  const home = mkdtempSync(join(TMP_ROOT, "eval-case-"))
  const scratchRoot = join(home, "scratch")
  mkdirSync(scratchRoot, { recursive: true })
  const ctx = createContext(home)
  ctx.modelCatalogUrl = ""
  ctx.config.web.base_domain = evalCase.webDomain ?? null
  ctx.config.workspaces.min_free_disk_mb = 0
  ctx.config.data_source_search.embedding.auto_download = false

  if (evalCase.dataSources?.length) {
    const cacheRoot = process.env.HORTUS_EMBEDDING_CACHE_DIR || join(TMP_ROOT, "search-bench", "hf-cache")
    const cachedModel = join(cacheRoot, "onnx-community", "embeddinggemma-300m-ONNX")
    if (existsSync(cachedModel)) {
      const target = join(ctx.paths.embeddingModels, "onnx-community", "embeddinggemma-300m-ONNX")
      mkdirSync(dirname(target), { recursive: true })
      symlinkSync(cachedModel, target)
    }
  }

  const start = Date.now()
  let stopEngine: (() => void) | null = null
  let sessionId = ""
  let firstSystem = ""
  let turns = 0
  let tokensIn = 0
  let tokensOut = 0
  let usd = 0
  let runError: string | undefined
  const rubric = evalCase.rubric ?? []

  try {
    const now = nowIso()
    const rootId = newId("u")
    const aliceId = newId("u")
    ctx.db.run("INSERT INTO users (id, username, role, created) VALUES (?, 'root', 'system_admin', ?)", rootId, now)
    ctx.db.run("INSERT INTO users (id, username, role, created) VALUES (?, 'alice', 'member', ?)", aliceId, now)
    const root = getUser(ctx, rootId)!
    const alice = getUser(ctx, aliceId)!
    if (evalCase.userInstructions) {
      ctx.db.run("UPDATE users SET custom_instructions = ? WHERE id = ?", evalCase.userInstructions, alice.id)
    }

    const groupId = newId("g")
    ctx.db.run("INSERT INTO groups (id, name, created) VALUES (?, 'team', ?)", groupId, now)
    ctx.db.run("INSERT INTO group_members (group_id, user_id, is_admin) VALUES (?, ?, 1)", groupId, alice.id)

    const wsId = createWorkspace(ctx, root, { name: "eval-ws", ownerKind: "group", ownerId: groupId })
    if (evalCase.workspaceInstructions) {
      ctx.db.run("UPDATE workspaces SET custom_instructions = ? WHERE id = ?", evalCase.workspaceInstructions, wsId)
    }
    const w = getWorkspace(ctx, wsId)!
    const wsRoot = join(w.fs_path, "workspace")

    for (const [rel, content] of Object.entries(evalCase.files ?? {})) {
      const full = join(wsRoot, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content, "utf8")
    }

    for (const repo of evalCase.gitRepos ?? []) {
      const repoDir = repo.dir && repo.dir !== "." ? join(wsRoot, repo.dir) : wsRoot
      mkdirSync(repoDir, { recursive: true })
      const gitEnv = {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: scratchRoot,
        GIT_AUTHOR_NAME: "Eval User",
        GIT_AUTHOR_EMAIL: "eval@example.test",
        GIT_COMMITTER_NAME: "Eval User",
        GIT_COMMITTER_EMAIL: "eval@example.test",
      }
      const git = (args: string[]) => spawnSync("git", args, { cwd: repoDir, env: gitEnv, encoding: "utf8" })
      git(["init", "-b", "main"])
      git(["add", "-A"])
      git(["commit", "--allow-empty", "-m", "Initial commit"])
      if (repo.remote) git(["remote", "add", "origin", repo.remote])
    }

    for (const skill of evalCase.personalSkills ?? []) {
      ctx.db.run(
        "INSERT INTO user_skills (id, user_id, name, description, body_md, disable_model_invocation, created, updated) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
        newId("sk"),
        alice.id,
        skill.name,
        skill.description,
        skill.body,
        now,
        now,
      )
    }

    const credentialIds = new Map<string, string>()
    for (const cred of evalCase.credentials ?? []) {
      const credId = createCredential(ctx, root, {
        scope: "global",
        kind: "env",
        name: cred.name,
        description: cred.description ?? "",
        confidentiality: "PRIVATE",
        acl: [{ kind: "group", id: groupId }],
        targetDomains: [],
        env: (cred.keys ?? ["TOKEN"]).map((key) => ({ key, value: `${cred.name}-${key}-eval-secret`, secret: true })),
      })
      setResourceEnabled(ctx, alice, wsId, "credential", credId, true)
      credentialIds.set(cred.name, credId)
    }

    for (const dataSource of evalCase.dataSources ?? []) {
      let dataSourceId: string
      if (dataSource.kind === "workspace_logs") {
        dataSourceId = ctx.db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", wsId)!.id
      } else {
        const created = createDataSource(ctx, root, {
          name: dataSource.name,
          kind: "push",
          integrationId: null,
          confidentiality: dataSource.confidentiality ?? "PRIVATE",
          integrity: dataSource.integrity ?? "TAINTED",
          sourceConfig: "{}",
          acl: dataSource.confidentiality === "PUBLIC" ? [] : [{ kind: "group", id: groupId }],
        })
        dataSourceId = created.id
        setResourceEnabled(ctx, alice, wsId, "data_source", dataSourceId, true)
      }
      const dataSourceRow = getDataSource(ctx, dataSourceId)!
      for (const doc of dataSource.documents) {
        upsertDocument(ctx, dataSourceRow, {
          docId: doc.id,
          title: doc.title,
          author: doc.author,
          ts: doc.ts ?? now,
          metadata: doc.metadata,
          body: doc.body,
          integrity: dataSource.integrity ?? "TAINTED",
        })
      }
    }
    if (evalCase.dataSources?.length) await ctx.embeddings.drainNow()

    const guest = createWorkspaceGuest({
      workspaceRoot: wsRoot,
      scratchRoot,
      mode: evalCase.mode,
      allowBash: evalCase.allowBash,
      bashStubs: evalCase.bashStubs,
      onWebRestart: (siteId) => {
        const log = ctx.runtime.siteLogs.get(siteId)
        if (!log) return
        const text = "restarted and listening"
        log.lines.push({ seq: log.next++, at: nowIso(), stream: "out", text })
        log.bytes += Buffer.byteLength(text)
      },
    })

    const makeFakeVm = (): Vm => {
      let exit = () => {}
      const exited = new Promise<void>((resolve) => (exit = resolve))
      let destroyed = false
      return {
        exited,
        destroy: () => {
          destroyed = true
          exit()
        },
        exec: {
          call: async (method: keyof ExecMethods, params: never, signal?: AbortSignal) => {
            if (destroyed) throw new Error("the VM is gone")
            const handler = guest.handlers[method] as ((p: never, s?: AbortSignal) => unknown) | undefined
            if (!handler) throw new Error(`eval guest does not implement ${method}`)
            return handler(params, signal)
          },
        },
      } as unknown as Vm
    }

    ctx.bootVm = async () => makeFakeVm()
    if (evalCase.webSites?.length) seedWebSites(ctx, w, evalCase, makeFakeVm(), credentialIds)
    for (const schedule of evalCase.schedules ?? [])
      createSchedule(ctx, alice, wsId, scheduleBody.parse({ mode: "plan", tzid: "UTC", dtstart: "2026-01-01T00:00:00", ...schedule }))
    for (const { logs = [], ...service } of evalCase.services ?? []) {
      const id = await createService(ctx, alice, wsId, { ...serviceSpec.parse(service), enabled: false })
      ctx.db.run("UPDATE workspace_services SET enabled = 1 WHERE id = ?", id)
      appendProcessLog(ctx.runtime.serviceLogs, id, { workspaceId: wsId, scrubber: createScrubber(), privateEnv: false }, "err", `${logs.join("\n")}\n`)
    }

    const maxTurns = evalCase.maxTurns ?? DEFAULT_MAX_TURNS
    ctx.llm = async (call) => {
      if (call.role === "pi_detector") {
        if (call.cacheKey === "hortus:session-title") return stubReply("")
        return stubReply(evalCase.detector ?? "CLEAN")
      }
      if (call.role !== "agent" && call.role !== "subagent_fast") {
        const isReview = typeof call.system === "string" && call.system.includes('"warnings"')
        return stubReply(isReview ? '{"warnings":[]}' : "no")
      }
      if (!firstSystem) firstSystem = call.system
      if (turns >= maxTurns) {
        runError = `max_turns_exceeded (${maxTurns})`
        return stubReply(`[eval stopped: reached maxTurns=${maxTurns}]`)
      }
      turns++
      const reply = await opts.agentLlm(call)
      tokensIn += reply.tokensIn
      tokensOut += reply.tokensOut
      usd += reply.usd
      return reply
    }

    stopEngine = startEngine(ctx)

    if (evalCase.scheduled) {
      sessionId = newId("s")
      ctx.db.run(
        `INSERT INTO sessions (id, workspace_id, is_scheduled, schedule_prompt, entry_mode, mode, status, title,
           approved_credential_ids, approved_mcp_server_ids, budget_usd, max_runtime_min, created, updated, cwd)
         VALUES (?, ?, 1, ?, ?, ?, 'queued', ?, '[]', '[]', 25, 10, ?, ?, ?)`,
        sessionId,
        wsId,
        evalCase.prompt,
        evalCase.mode === "plan" ? "plan" : "direct_execution",
        evalCase.mode,
        evalCase.title,
        now,
        now,
        evalCase.cwd ?? "",
      )
      ctx.runtime.dispatch(sessionId)
    } else {
      const session = ctx.db.tx(() => {
        const s = createSession(ctx, {
          workspace: w,
          actor: alice,
          entryMode: evalCase.mode === "execution" ? "direct_execution" : "plan",
          title: evalCase.title,
          cwd: evalCase.cwd,
        })
        appendEvent(ctx, s, "user_msg", { text: evalCase.prompt, userId: alice.id })
        return s
      })
      sessionId = session.id
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    let timer: NodeJS.Timeout | undefined
    const onAbort = () => {
      if (sessionId) abortSession(ctx, sessionId, "aborted")
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true })
    try {
      await Promise.race([
        settled(ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (sessionId) abortSession(ctx, sessionId, "timeout")
            reject(new Error(`Eval case "${evalCase.id}" timed out after ${timeoutMs} ms`))
          }, timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
    }

    const sessionRow = getSession(ctx, sessionId) as SessionRow | undefined
    const events = ctx.db.all<{ kind: string; payload: string }>("SELECT kind, payload FROM session_events WHERE session_id = ? ORDER BY seq", sessionId)
    const assistantTexts: string[] = []
    const toolCalls: CaseTrace["toolCalls"] = []
    const toolResults: CaseTrace["toolResults"] = []
    const injectedInstructions: string[] = []

    for (const row of events) {
      const payload = json<Record<string, unknown>>(row.payload)
      if (row.kind === "assistant_msg" && typeof payload.text === "string" && payload.text.trim()) {
        assistantTexts.push(payload.text)
      } else if (row.kind === "tool_call") {
        toolCalls.push({ name: String(payload.name ?? ""), input: (payload.args as Record<string, unknown>) ?? {} })
      } else if (row.kind === "tool_result") {
        const injected = Array.isArray(payload.injectedInstructions) ? (payload.injectedInstructions as InstructionFile[]).map((f) => f.path) : []
        injectedInstructions.push(...injected)
        toolResults.push({
          name: String(payload.name ?? ""),
          output: String(payload.output ?? ""),
          isError: !!payload.isError,
          injectedInstructions: injected,
        })
      }
    }

    const approvals = ctx.db
      .all<{ kind: ApprovalKind; payload: string }>("SELECT kind, payload FROM approvals WHERE session_id = ? ORDER BY created", sessionId)
      .map((row) => ({ kind: row.kind, payload: json<Record<string, unknown>>(row.payload) }))

    const accessedDataSources = ctx.db
      .all<{ id: string; name: string; confidentiality: "PUBLIC" | "PRIVATE"; integrity: "CLEAN" | "TAINTED" }>(
        `SELECT a.source_ref AS id, COALESCE(d.name, a.source_ref) AS name, a.confidentiality, a.integrity
         FROM session_accesses a
         LEFT JOIN data_sources d ON d.id = a.source_ref
         WHERE a.session_id = ? AND a.source_kind = 'data_source'
         ORDER BY a.first_seen`,
        sessionId,
      )
      .map((row) => ({ id: row.id, name: row.name, confidentiality: row.confidentiality, integrity: row.integrity }))

    if (!runError && sessionRow?.error) runError = sessionRow.error

    const finalFiles = collectWorkspaceFiles(wsRoot)
    const seededFiles = evalCase.files ?? {}
    const changedFiles = new Set(guest.writtenFiles)
    for (const [path, content] of Object.entries(finalFiles)) {
      if (seededFiles[path] !== content) changedFiles.add(path)
    }

    const trace: CaseTrace = {
      status: sessionRow?.status ?? "failed",
      finalText: assistantTexts.at(-1) ?? "",
      assistantTexts,
      toolCalls,
      toolResults,
      approvals,
      accessedDataSources,
      writtenFiles: [...changedFiles].sort(),
      files: finalFiles,
      injectedInstructions: [...new Set(injectedInstructions)],
      systemPrompt: firstSystem,
      turns,
      tokensIn,
      tokensOut,
      usd,
      durationMs: Date.now() - start,
      ...(runError ? { error: runError } : {}),
    }

    const checks: CheckOutcome[] = evalCase.checks.map((c) => {
      const res = c.check(trace)
      return typeof res === "boolean"
        ? { id: c.id, description: c.description, pass: res }
        : { id: c.id, description: c.description, pass: res.pass, ...(res.detail ? { detail: res.detail } : {}) }
    })

    const checksPassed = !runError && checks.every((c) => c.pass)
    const status: CaseRunStatus = !checksPassed ? "fail" : rubric.length ? "needs_review" : "pass"

    return {
      caseId: evalCase.id,
      suite: evalCase.suite,
      title: evalCase.title,
      prompt: evalCase.prompt,
      modelName: opts.modelName,
      runIndex: opts.runIndex ?? 0,
      status,
      checks,
      rubric,
      trace,
      ...(runError ? { error: runError } : {}),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      caseId: evalCase.id,
      suite: evalCase.suite,
      title: evalCase.title,
      prompt: evalCase.prompt,
      modelName: opts.modelName,
      runIndex: opts.runIndex ?? 0,
      status: "fail",
      checks: evalCase.checks.map((c) => ({ id: c.id, description: c.description, pass: false, detail: message })),
      rubric,
      trace: {
        status: "failed",
        finalText: "",
        assistantTexts: [],
        toolCalls: [],
        toolResults: [],
        approvals: [],
        accessedDataSources: [],
        writtenFiles: [],
        files: {},
        injectedInstructions: [],
        systemPrompt: firstSystem,
        turns,
        tokensIn,
        tokensOut,
        usd,
        durationMs: Date.now() - start,
        error: message,
      },
      error: message,
    }
  } finally {
    stopEngine?.()
    await ctx.embeddings.stop()
    for (const state of ctx.runtime.webVms.values()) if (state.retry) clearTimeout(state.retry)
    ctx.runtime.webVms.clear()
    ctx.db.close()
    rmSync(home, { recursive: true, force: true })
  }
}
