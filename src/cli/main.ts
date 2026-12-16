#!/usr/bin/env node
import { mkdirSync, readFileSync } from "node:fs"
import { request } from "node:http"
import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { text } from "node:stream/consumers"
import { Command } from "commander"

import { loadConfig } from "../daemon/config.ts"
import { prefetchLocalPreset } from "../daemon/core/embeddings.ts"
import { expandHome, resolvePaths } from "../daemon/paths.ts"
import { buildImage } from "../daemon/vm/image.ts"
import type {
  CheckKind,
  CheckSandbox,
  DataSourceReindexMode,
  DataSourceSearchStatus,
  Schedule,
  ScheduleCheckRun,
  ScheduleMode,
  SubagentRun,
  WorkspaceSkills,
} from "../shared/model.ts"
import { WEB_SERVICE_IDS, WEB_SERVICES, webServiceOf } from "../shared/search.ts"
import { workspacePath } from "../shared/skills.ts"
import { checkStatusText, scheduleErrorText, subagentOutcomeText, webErrorText } from "../shared/wording.ts"

function call<T>(path: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: resolvePaths().cliSock, path, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let text = ""
      res.on("data", (chunk) => (text += chunk))
      res.on("end", () => {
        const data = JSON.parse(text || "{}") as T & { error?: string }
        if (res.statusCode === 200) resolve(data)
        else reject(new Error(data.error ?? `hortusd answered ${res.statusCode}`))
      })
    })
    req.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" || e.code === "ECONNREFUSED" ? new Error("hortusd is not running. Start it with `hortusd` first.") : e),
    )
    req.end(JSON.stringify(payload))
  })
}

let piped: Promise<string[]> | undefined

async function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) {
    piped ??= text(process.stdin).then((input) => input.replace(/\n$/, "").split("\n"))
    const answer = (await piped).shift()
    if (answer === undefined) throw new Error(`No answer was given for "${question.trim()}"`)
    return answer.replace(/\r$/, "")
  }
  let muted = false
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk)
      done()
    },
  })
  const rl = createInterface({ input: process.stdin, output, terminal: true })
  try {
    const answer = rl.question(question)
    muted = hidden
    return await answer
  } finally {
    rl.close()
    if (hidden) process.stdout.write("\n")
  }
}

const program = new Command("hortus").description("hortus admin CLI (talks to the local hortusd)")

program
  .command("init")
  .description("create the first System Admin")
  .option("-u, --username <name>")
  .action(async (opts: { username?: string }) => {
    const username = opts.username ?? (await ask("Admin username: "))
    const password = await ask("Password (12+ characters): ", true)
    if (process.stdin.isTTY && password !== (await ask("Repeat password: ", true))) throw new Error("The two passwords don't match.")
    const created = await call<{ username: string }>("/init", { username, password })
    console.log(`Created System Admin "${created.username}". Sign in at the Console to continue.`)
  })

program
  .command("invite")
  .description("manage invite codes")
  .command("create")
  .option("--role <role>", "member or system_admin", "member")
  .option("--days <days>", "days until the code expires", "7")
  .action(async (opts: { role: string; days: string }) => {
    const invite = await call<{ code: string; expiresAt: string }>("/invite", { role: opts.role, days: Number(opts.days) })
    console.log(`Invite code (shown once): ${invite.code}\nExpires: ${invite.expiresAt}`)
  })

program
  .command("user")
  .description("manage users")
  .command("reset-password <username>")
  .action(async (username: string) => {
    const reset = await call<{ password: string }>("/reset-password", { username })
    console.log(`Temporary password for ${username} (shown once): ${reset.password}\nAll of their Console sessions were signed out.`)
  })

program
  .command("provider")
  .description("manage LLM provider API keys")
  .command("set <name>")
  .description(
    `store an API key (encrypted) for a provider, e.g. anthropic, openai, openrouter, embedding:openai, or a web search service: ${WEB_SERVICE_IDS.map((id) => `search:${id}`).join(", ")}`,
  )
  .option("--api <format>", "API format: anthropic, openai_chat, or openai_responses")
  .option("--base-url <url>", "override the provider's API endpoint")
  .option("--read-pages", "web search services only: also read pages that refuse hortus, need JavaScript or are PDFs")
  .option("--no-read-pages", "web search services only: stop reading pages through this service")
  .option("--no-key", "web search services that work without a key: remove the stored API key and don't ask for one")
  .option(
    "--set <setting=value>",
    "web search services only: a service setting such as the model, e.g. --set model=gpt-6-luna; repeat for more, and give an empty value to go back to the default",
    (pair: string, all: string[]) => [...all, pair],
    [],
  )
  .action(async (name: string, opts: { api?: string; baseUrl?: string; readPages?: boolean; key: boolean; set: string[] }) => {
    const options = Object.fromEntries(
      opts.set.map((pair) => {
        const at = pair.indexOf("=")
        if (at < 1) throw new Error(`Write --set as setting=value, for example --set model=gpt-6-luna (got "${pair}").`)
        return [pair.slice(0, at).trim(), pair.slice(at + 1).trim()]
      }),
    )
    const service = webServiceOf(name.trim())
    const keyless = !!service && WEB_SERVICES[service].key === "none"
    const blank = !service ? "" : WEB_SERVICES[service].key === "required" ? " (Enter keeps a stored key)" : " (Enter keeps a stored key, or goes without one)"
    const apiKey = keyless || !opts.key ? "" : (process.env.HORTUS_PROVIDER_KEY ?? (await ask(`API key for ${name}${blank}: `, true)))
    await call("/provider", {
      name,
      api: opts.api,
      apiKey,
      baseUrl: opts.baseUrl,
      readPages: opts.readPages,
      ...(opts.key ? {} : { clearKey: true }),
      ...(opts.set.length ? { options } : {}),
    })
    console.log(`Saved "${name}".`)
  })

program
  .command("cred")
  .description("manage credentials")
  .command("import-storage-state <file>")
  .description("store a Playwright storageState JSON file (cookies and local storage) as a user's personal browser sign-in; only data for --domains is kept")
  .requiredOption("--user <username>", "the user who owns the credential (the import runs with their permissions)")
  .requiredOption("--domains <list>", "comma-separated sites the sign-in is for, e.g. github.com,gist.github.com")
  .option("--name <name>", "name for a new credential")
  .option("--credential <id>", "replace the sign-in of this existing credential instead of creating one")
  .option("--description <text>", "what the sign-in is for", "")
  .action(async (file: string, opts: { user: string; name?: string; credential?: string; description: string; domains: string }) => {
    if (!opts.name === !opts.credential) throw new Error("Give either --name (new credential) or --credential (replace an existing one).")
    let storageState: unknown
    try {
      storageState = JSON.parse(readFileSync(file, "utf8"))
    } catch (error) {
      throw new Error(`${file} could not be read as JSON: ${(error as Error).message}`, { cause: error })
    }
    const targetDomains = opts.domains
      .split(",")
      .map((domain) => domain.trim())
      .filter(Boolean)
    await call("/cred/import-storage-state", {
      username: opts.user,
      name: opts.name,
      credentialId: opts.credential,
      description: opts.description,
      targetDomains,
      storageState,
    })
    console.log(
      opts.credential
        ? "Replaced the stored sign-in."
        : `Saved "${opts.name}" as a personal browser sign-in of ${opts.user}. Enable it in a workspace to use it.`,
    )
  })

program
  .command("image")
  .description("manage the microVM image")
  .command("build")
  .description("build the guest kernel, initramfs and root filesystem (needs docker or podman)")
  .action(async () => {
    const paths = resolvePaths()
    const imageDir = expandHome(loadConfig(paths).vm.image_dir, paths.home)
    await buildImage(imageDir, (line) => console.log(line))
    console.log(`Image ready in ${imageDir}. New VMs use it immediately.`)
  })

program
  .command("ssh")
  .description("workspace SSH access")
  .command("fingerprint")
  .description("print the SSH host key fingerprint, so people can check it the first time they connect")
  .action(async () => {
    const { fingerprint } = await call<{ fingerprint: string }>("/ssh/fingerprint", {})
    console.log(`ED25519 ${fingerprint}`)
  })

const web = program.command("web").description("web app sandboxes")
web
  .command("status")
  .description("list workspaces that host web apps and the state of their web sandboxes")
  .action(async () => {
    const { baseDomain, workspaces } = await call<{
      baseDomain: string | null
      workspaces: { id: string; name: string; sites: number; enabled: number; status: string; error: string | null }[]
    }>("/web/status", {})
    console.log(baseDomain ? `Web hosting is on for *.${baseDomain}.` : "Web hosting is off (web.base_domain is not set).")
    for (const w of workspaces) console.log(`${w.id}  ${w.name}  ${w.enabled}/${w.sites} apps on  ${w.status}${w.error ? `  ${webErrorText(w.error)}` : ""}`)
  })
for (const [action, description, done] of [
  ["start", "start the web sandbox of a workspace", "Started"],
  ["stop", "stop the web sandbox of a workspace; its apps stay stopped until someone starts it again", "Stopped"],
  ["reboot", "restart the web sandbox of a workspace (starts it if it is stopped)", "Restarted"],
] as const) {
  web
    .command(`${action} <workspace_id>`)
    .description(description)
    .action(async (workspaceId: string) => {
      await call(`/web/${action}`, { workspaceId })
      console.log(`${done} the web sandbox of ${workspaceId}.`)
    })
}

const SANDBOX_STATE: Record<CheckSandbox["status"], string> = { starting: "starting", running: "running", draining: "shutting down" }
const MODE: Record<ScheduleMode, string> = { plan: "plan", execution: "execution", script: "notify only" }
const CHECK_KIND: Record<Exclude<CheckKind, "none">, string> = { command: "command", http: "web address", web_site: "web app", data_source: "data source" }

const check = program.command("check").description("check sandboxes, which run the command checks of schedules")
check
  .command("status")
  .description("list the check sandboxes that are running and the schedules whose checks are running in them")
  .action(async () => {
    const { sandboxes } = await call<{ sandboxes: (CheckSandbox & { name: string; checks: string[] })[] }>("/check/status", {})
    if (!sandboxes.length) console.log("No check sandbox is running.")
    for (const s of sandboxes) {
      const running = s.runningChecks ? `checks running: ${s.checks.join(", ")}` : "no checks running"
      console.log(`${s.workspaceId}  ${s.name}  ${SANDBOX_STATE[s.status]} since ${s.since}  ${running}  last used ${s.lastUsedAt}`)
    }
  })
for (const [action, description, done, idle] of [
  [
    "stop",
    "stop the check sandbox of a workspace; checks running in it are skipped, and the next check starts a fresh one",
    "Stopped",
    "No check sandbox is running in",
  ],
  ["restart", "stop the check sandbox of a workspace and start a fresh one", "Restarted", "Started a check sandbox in"],
] as const) {
  check
    .command(`${action} <workspace_id>`)
    .description(description)
    .action(async (workspaceId: string) => {
      const { stopped, name } = await call<{ stopped: boolean; name: string }>(`/check/${action}`, { workspaceId })
      console.log(stopped ? `${done} the check sandbox of ${name}.` : `${idle} ${name}.`)
    })
}

const schedule = program.command("schedule").description("scheduled tasks and their checks")
schedule
  .command("list <workspace_id>")
  .description("list the schedules of a workspace with the result of their latest check")
  .action(async (workspaceId: string) => {
    const { schedules } = await call<{ schedules: Schedule[] }>("/schedule/list", { workspaceId })
    if (!schedules.length) console.log("This workspace has no schedules.")
    for (const s of schedules) {
      const check =
        s.checkKind === "none"
          ? "no check"
          : `${CHECK_KIND[s.checkKind]} check: ${s.lastCheckStatus ? checkStatusText(s.lastCheckStatus, { mode: s.mode, kind: s.checkKind }) : "not checked yet"}`
      const state = s.enabled ? `next ${s.upcoming[0] ?? "never"}` : s.lastError ? `off: ${scheduleErrorText(s.lastError)}` : "off"
      console.log(`${s.id}  ${s.name}  ${MODE[s.mode]}  ${check}  ${state}`)
    }
  })
schedule
  .command("check <schedule_id>")
  .description("run a schedule's check once and print the result; by default a test, which adds to the Check log but doesn't act or change the schedule")
  .option("--live", "run it for real: record the result and act on a problem as a scheduled check would")
  .action(async (scheduleId: string, options: { live?: boolean }) => {
    const { run } = await call<{ run: ScheduleCheckRun }>("/schedule/check", { scheduleId, live: !!options.live })
    console.log(`${checkStatusText(run.status, { mode: run.mode, kind: run.checkKind })} (${run.durationMs} ms)${run.error ? `: ${run.error}` : ""}`)
    if (run.output) console.log(`\n${run.output}`)
    if (run.status === "failed" || run.status === "check_error") process.exitCode = 1
  })

type Inspected = { name: string; context: WorkspaceSkills }
const inspect = (workspaceId: string, options: { cwd?: string; diagnostics?: boolean }) =>
  call<Inspected>("/context/inspect", { workspaceId, cwd: options.cwd ?? "", diagnostics: !!options.diagnostics })
const folderLine = ({ cwd, cwdMissing }: WorkspaceSkills) =>
  `Working folder: ${workspacePath(cwd)}${cwdMissing ? " (it doesn't exist, so /workspace is used instead)" : ""}`
const skillLine = (skill: WorkspaceSkills["skills"][number]) =>
  [skill.userInvocable ? `/${skill.handle}` : `${skill.name} (agent only)`, skill.path, skill.description].filter(Boolean).join("  ")

program
  .command("context")
  .description("what a session sees when it starts")
  .command("inspect <workspace_id>")
  .description("show the AGENTS.md files and skills a new session in this workspace would load; personal skills and instructions are not included")
  .option("--cwd <dir>", "the session's working folder, relative to /workspace")
  .option("--diagnostics", "also list AGENTS.md and SKILL.md files that were skipped, and why")
  .action(async (workspaceId: string, options: { cwd?: string; diagnostics?: boolean }) => {
    const { name, context } = await inspect(workspaceId, options)
    console.log(`Workspace: ${name}\n${folderLine(context)}`)
    console.log(`\nAGENTS.md loaded at the start:${context.instructions.length ? "" : " none"}`)
    for (const file of context.instructions) console.log(`  ${file.path}  ${file.bytes} bytes`)
    if (context.otherInstructions.length) {
      console.log("\nOther AGENTS.md files, listed for the agent but loaded only when it works in their folder:")
      for (const path of context.otherInstructions) console.log(`  ${path}`)
    }
    console.log(`\nSkills:${context.skills.length ? "" : " none"}`)
    for (const skill of context.skills) console.log(`  ${skillLine(skill)}`)
    if (context.laterInstructions?.length) {
      console.log("\nAGENTS.md files the agent reads when it first opens a file in their folder:")
      for (const path of context.laterInstructions) console.log(`  ${path}`)
    }
    if (options.diagnostics) {
      console.log(`\nProblems:${context.problems.length ? "" : " none"}`)
      for (const problem of context.problems) console.log(`  ${problem.path}: ${problem.problem}`)
    }
  })

program
  .command("skills")
  .description("workspace skills")
  .command("list <workspace_id>")
  .description("list the skills in a workspace's files, with the /name people type to use them")
  .option("--cwd <dir>", "the session's working folder, relative to /workspace")
  .action(async (workspaceId: string, options: { cwd?: string }) => {
    const { context } = await inspect(workspaceId, options)
    if (context.cwdMissing) console.log(folderLine(context))
    if (!context.skills.length) console.log("This workspace has no skills.")
    for (const skill of context.skills) console.log(skillLine(skill))
  })

const session = program.command("session").description("agent sessions")
session
  .command("subagents <session_id>")
  .description("list the subagents a session's agent started, newest last")
  .action(async (sessionId: string) => {
    const { runs } = await call<{ runs: SubagentRun[] }>("/session/subagents", { sessionId })
    if (!runs.length) console.log("The agent in this session hasn't started any subagents.")
    for (const r of runs) {
      const where = r.executionMode === "background" ? "background" : "waited for"
      console.log(`${r.id}  ${r.agentName}  ${where}  ${subagentOutcomeText(r.status, r.error)}  ${r.description}`)
    }
  })
session
  .command("subagent-cancel <session_id> [run_id]")
  .description("stop a subagent working in the background, or all of them with --all; the agent learns about it with the next message")
  .option("--all", "stop every subagent working in the background in this session")
  .action(async (sessionId: string, runId: string | undefined, options: { all?: boolean }) => {
    if (!runId === !options.all) throw new Error("Give either a subagent id or --all.")
    const { cancelled, notRunning } = await call<{ cancelled: string[]; notRunning: string[] }>("/session/subagent-cancel", {
      sessionId,
      runIds: runId ? [runId] : null,
    })
    if (cancelled.length) console.log(`Stopped ${cancelled.length === 1 ? "1 subagent" : `${cancelled.length} subagents`}.`)
    else if (notRunning.length) console.log(`${notRunning[0]} isn't working in the background.`)
    else console.log("No subagent is working in the background in this session.")
  })

const dataSource = program.command("data-source").description("data source search index and local embedding models")
dataSource
  .command("status")
  .description("show the data source search index mode, state, queue counts and local model cache size")
  .action(async () => {
    const s = await call<DataSourceSearchStatus>("/data-source/status", {})
    console.log(`Mode: ${s.mode}${s.model ? ` (${s.model})` : ""}`)
    console.log(`State: ${s.state}${s.reason ? ` — ${s.reason}` : ""}`)
    console.log(`Pending documents: ${s.lexicalPendingDocs} for keyword search, ${s.chunkingPendingDocs} for semantic search`)
    console.log(`Chunks: ${s.embeddedChunks} embedded, ${s.pendingChunks} pending, ${s.failedChunks} failed`)
    if (s.cacheBytes > 0) console.log(`Model cache: ${(s.cacheBytes / (1024 * 1024)).toFixed(1)} MB`)
    if (s.externalApiTarget) console.log(`Notice: private data sources and what people type in Search are sent to an external API (${s.externalApiTarget}).`)
    if (s.note) console.log(`Note: ${s.note}`)
  })
dataSource
  .command("prefetch")
  .description("download and verify the configured local embedding model so hortusd can run offline")
  .action(async () => {
    const paths = resolvePaths()
    mkdirSync(paths.home, { recursive: true, mode: 0o700 })
    const config = loadConfig(paths)
    if (config.data_source_search.embedding.mode !== "local") {
      throw new Error(`data_source_search.embedding.mode is "${config.data_source_search.embedding.mode}". Prefetch is only for "local" mode.`)
    }
    const result = await prefetchLocalPreset(paths, config, { onProgress: (line) => console.log(line) })
    try {
      await call("/data-source/prefetch-notify", {})
    } catch {
      /* offline prefetch before hortusd starts is supported */
    }
    console.log(
      result.downloaded > 0
        ? `Downloaded and verified ${result.preset.id} (${result.downloaded} file${result.downloaded === 1 ? "" : "s"}) in ${result.dir}.`
        : `${result.preset.id} is already cached and verified in ${result.dir}.`,
    )
  })
const REINDEX_MESSAGE: Record<DataSourceReindexMode, string> = {
  lexical: "Queued keyword index rebuild",
  embeddings: "Queued embeddings rebuild",
  retry_failed: "Queued retry of failed chunks",
  purge_embeddings: "Queued removal of stored embeddings",
}
dataSource
  .command("reindex [data_source_id]")
  .description("queue a background rebuild of the search index")
  .option("--embeddings", "clear and rebuild embeddings (requires embedding mode local or api)")
  .option("--retry-failed", "retry chunks that reached the failure limit (requires embedding mode local or api)")
  .option("--purge-embeddings", 'remove cached model files and stored embeddings (requires embedding mode "off")')
  .action(async (dataSourceId: string | undefined, opts: { embeddings?: boolean; retryFailed?: boolean; purgeEmbeddings?: boolean }) => {
    const flags = [opts.embeddings && "embeddings", opts.retryFailed && "retry_failed", opts.purgeEmbeddings && "purge_embeddings"].filter(
      Boolean,
    ) as DataSourceReindexMode[]
    if (flags.length > 1) throw new Error("Pass at most one of --embeddings, --retry-failed, or --purge-embeddings.")
    const mode: DataSourceReindexMode = flags[0] ?? "lexical"
    await call("/data-source/reindex", { ...(dataSourceId ? { dataSourceId } : {}), mode })
    console.log(`${REINDEX_MESSAGE[mode]}${dataSourceId ? ` for ${dataSourceId}` : " for all data sources"}.`)
  })

program
  .command("pause")
  .description("stop all LLM spending: running turns halt at the next step and nothing new starts")
  .action(async () => {
    await call("/paused", { paused: true })
    console.log("hortus is paused. Run `hortus resume` to continue.")
  })

program
  .command("resume")
  .description("resume after `hortus pause`")
  .action(async () => {
    await call("/paused", { paused: false })
    console.log("hortus resumed.")
  })

program.parseAsync().catch((e: Error) => {
  console.error(`hortus: ${e.message}`)
  process.exit(1)
})
