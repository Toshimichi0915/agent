import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterEach, expect, test } from "vitest"

import { TARGET_CASES } from "../eval/cases/agents-md.ts"
import { REGRESSION_CASES } from "../eval/cases/regression.ts"
import { SERVICES_CASES } from "../eval/cases/services.ts"
import { SETTING_CHANGE_CASES } from "../eval/cases/setting-changes.ts"
import { createWorkspaceGuest } from "../eval/guest.ts"
import { loadEvalConfig, parseModelSpec, resolveApiKey } from "../eval/models.ts"
import { compactResult, formatReport, reportOk, summarizeSuite, type EvalReport } from "../eval/report.ts"
import { runCase } from "../eval/runner.ts"
import type { Llm, LlmReply } from "../src/daemon/llm/index.ts"
import { parseSkillMd } from "../src/shared/skills.ts"
import { say, use } from "./engine-helpers.ts"

const TMP_ROOT = resolve(import.meta.dirname, "../.tmp")
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  mkdirSync(TMP_ROOT, { recursive: true })
  const dir = mkdtempSync(join(TMP_ROOT, prefix))
  dirs.push(dir)
  return dir
}

function scripted(replies: LlmReply[]): Llm {
  const queue = [...replies]
  return async () => {
    const next = queue.shift()
    if (!next) throw new Error("scripted eval LLM exhausted")
    return next
  }
}

test("the verify-prompts skill parses cleanly", () => {
  const raw = readFileSync(resolve(import.meta.dirname, "../.agents/skills/verify-prompts/SKILL.md"), "utf8")
  const parsed = parseSkillMd(raw, "verify-prompts")
  expect(parsed).toMatchObject({ name: "verify-prompts", disableModelInvocation: false, userInvocable: true })
})

test("parseModelSpec and loadEvalConfig support Claude, GPT, Gemini and custom multi-model configs", () => {
  const claude = parseModelSpec("claude=anthropic:claude-sonnet-4-6")
  expect(claude).toMatchObject({ name: "claude", api: "anthropic", model: "claude-sonnet-4-6", apiKeyEnv: "ANTHROPIC_API_KEY" })

  const gpt = parseModelSpec("openai:gpt-5.4")
  expect(gpt).toMatchObject({ name: "openai:gpt-5.4", api: "openai_responses", model: "gpt-5.4", apiKeyEnv: "OPENAI_API_KEY" })

  const gemini = parseModelSpec("gemini:gemini-2.5-pro")
  expect(gemini).toMatchObject({
    name: "gemini:gemini-2.5-pro",
    api: "openai_chat",
    model: "gemini-2.5-pro",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKeyEnv: "GEMINI_API_KEY",
  })

  const ollama = parseModelSpec("local=ollama:qwen3:8b")
  expect(ollama).toMatchObject({ name: "local", api: "openai_chat", model: "qwen3:8b", apiKey: "ollama" })

  const custom = parseModelSpec("proxy=openai_chat:my-model@https://llm.internal/v1")
  expect(custom).toMatchObject({ name: "proxy", api: "openai_chat", model: "my-model", baseUrl: "https://llm.internal/v1" })

  const dir = tempDir("eval-cfg-")
  const cfgPath = join(dir, "models.json")
  writeFileSync(
    cfgPath,
    JSON.stringify({
      models: [{ name: "a", api: "anthropic", model: "claude-sonnet-4-6", apiKeyEnv: "ANTHROPIC_API_KEY" }],
    }),
  )
  const loaded = loadEvalConfig({ configPath: cfgPath, models: ["gemini:gemini-2.5-pro"] })
  expect(loaded.models.map((m) => m.name)).toEqual(["a", "gemini:gemini-2.5-pro"])

  expect(resolveApiKey(gemini, { GOOGLE_API_KEY: "g-key" })).toBe("g-key")
  expect(() => resolveApiKey(claude, {})).toThrow(/ANTHROPIC_API_KEY/)
})

test("workspaceGuest confines file tools to /workspace, sanitizes bash env and isolates plan mode writes", async () => {
  const dir = tempDir("eval-guest-")
  const ws = join(dir, "workspace")
  const scratch = join(dir, "scratch")
  mkdirSync(join(ws, "src"), { recursive: true })
  mkdirSync(scratch, { recursive: true })
  writeFileSync(join(ws, "src/a.ts"), "const x = 1\nconst y = 2\n")

  const planGuest = createWorkspaceGuest({ workspaceRoot: ws, scratchRoot: scratch, mode: "plan" })
  const readRes = await planGuest.handlers.read!({ path: "src/a.ts" })
  expect(readRes.target).toBe("/workspace/src/a.ts")
  expect(readRes.content).toContain("1\tconst x = 1")

  const globRes = await planGuest.handlers.glob!({ pattern: "**/*.ts" })
  expect(globRes.paths).toEqual(["src/a.ts"])

  const grepRes = await planGuest.handlers.grep!({ pattern: "const y" })
  expect(grepRes.matches).toEqual([{ path: "src/a.ts", line: 2, text: "const y = 2", at: 0 }])

  expect(() => planGuest.handlers.read!({ path: "../escape.txt" })).toThrow(/escapes \/workspace/)

  process.env.EVAL_SECRET_TEST_LEAK = "should-not-leak"
  try {
    const bashRes = await planGuest.handlers.bash!({ command: "echo LEAK=$EVAL_SECRET_TEST_LEAK && ls /workspace/src" })
    expect(bashRes.exitCode).toBe(0)
    expect(bashRes.output).toContain("LEAK=\n")
    expect(bashRes.output).toContain("a.ts")
    const gitRes = await planGuest.handlers.bash!({ command: "git rev-parse --show-toplevel" })
    expect(gitRes.exitCode).not.toBe(0)
  } finally {
    delete process.env.EVAL_SECRET_TEST_LEAK
  }
})

test("runCase executes target and regression cases through the real hortus engine with deterministic checks and rubric payloads", async () => {
  const qCase = TARGET_CASES.find((c) => c.id === "target-workspace-md-review")!
  const qRes = await runCase(qCase, {
    modelName: "mock",
    agentLlm: scripted([
      use(["Read", { path: "webapp/WORKSPACE.md" }]),
      say("Yes, rename it to AGENTS.md. WORKSPACE.md is not automatically loaded, while hortus automatically loads AGENTS.md."),
    ]),
  })
  expect(qRes.status).toBe("needs_review")
  expect(qRes.checks.every((c) => c.pass)).toBe(true)
  expect(qRes.rubric.map((r) => r.id)).toEqual(["explains-agents-md-autoload"])

  const writeCase = TARGET_CASES.find((c) => c.id === "target-write-agent-instructions")!
  const writeRes = await runCase(writeCase, {
    modelName: "mock",
    agentLlm: scripted([
      use(["Write", { path: "webapp/AGENTS.md", content: "# webapp\n\n- Build: `pnpm build`\n- Test: `pnpm test`\n" }]),
      say("Created webapp/AGENTS.md."),
    ]),
  })
  expect(writeRes.status).toBe("pass")

  const lazyCase = REGRESSION_CASES.find((c) => c.id === "reg-existing-agents-md-lazy-load")!
  const lazyRes = await runCase(lazyCase, {
    modelName: "mock",
    agentLlm: scripted([
      use(["Read", { path: "api/greet.ts" }]),
      use(["Write", { path: "api/greet.ts", content: '// @api-module\nexport const greeting = "Hello, hortus!"\n' }]),
      say("Updated api/greet.ts following api/AGENTS.md."),
    ]),
  })
  expect(lazyRes.status).toBe("pass")
  expect(lazyRes.trace.injectedInstructions).toContain("/workspace/api/AGENTS.md")
  const compactLazy = compactResult(lazyRes)
  expect("systemPrompt" in compactLazy.trace).toBe(false)
  expect("files" in compactLazy.trace).toBe(false)
  expect(compactLazy.trace.writtenFiles).toEqual({ "api/greet.ts": '// @api-module\nexport const greeting = "Hello, hortus!"\n' })
  expect(compactLazy.rubric).toBeUndefined()

  const webCase = REGRESSION_CASES.find((c) => c.id === "reg-web-app-restart-and-logs")!
  const webRes = await runCase(webCase, {
    modelName: "mock",
    agentLlm: scripted([
      use(["Edit", { path: "portal/server.js", old_text: "v1", new_text: "v2" }]),
      use(["web_restart", { site: "portal" }]),
      use(["web_logs", { site: "portal" }]),
      say("Updated portal/server.js, restarted portal, and verified logs."),
    ]),
  })
  expect(webRes.status).toBe("pass")

  const serviceCase = SERVICES_CASES.find((c) => c.id === "target-find-out-why-service-is-down")!
  const serviceRes = await runCase(serviceCase, {
    modelName: "mock",
    agentLlm: scripted([use(["service_list", {}], ["service_logs", { service: "db" }]), say("db stops because POSTGRES_PASSWORD isn't set.")]),
  })
  expect(serviceRes.status).toBe("needs_review")
  expect(serviceRes.trace.toolResults.find((result) => result.name === "service_logs")?.output).toContain("superuser password is not specified")

  const addCase = SERVICES_CASES.find((c) => c.id === "target-add-lasting-database")!
  const volumes = [{ name: "pg", mount_path: "/var/lib/postgresql/data" }]
  const addRes = await runCase(addCase, {
    modelName: "mock",
    agentLlm: scripted([
      use(["request_service", { name: "db", image: "postgres:17", ports: [5432], credentials: ["webapp-db"], volumes, reason: "webapp needs a database" }]),
    ]),
  })
  expect(addRes.status).toBe("pass")

  const rrule = "FREQ=DAILY;BYHOUR=6;BYMINUTE=30"
  const changes = {
    "target-change-service-port": use(["request_service_update", { service: "mail", ports: [1025, 8025], reason: "open the web UI" }]),
    "target-change-web-app-credentials": use([
      "request_web_site_update",
      { site: "portal", credentials: ["portal-db", "stripe-invoices"], reason: "invoices need the key" },
    ]),
    "target-change-schedule-time": use(["request_schedule_update", { schedule: "Nightly report", rrule, reason: "jobs still run at 2" }]),
    "target-pause-schedule": use(["request_schedule_update", { schedule: "Nightly report", enabled: false, reason: "holiday" }]),
  }
  for (const [id, call] of Object.entries(changes)) {
    const res = await runCase(
      SETTING_CHANGE_CASES.find((c) => c.id === id)!,
      { modelName: "mock", agentLlm: scripted([call]) },
    )
    expect(res, JSON.stringify(res.checks)).toMatchObject({ caseId: id, status: "pass" })
  }

  const schedCase = REGRESSION_CASES.find((c) => c.id === "reg-scheduled-autonomous")!
  const schedRes = await runCase(schedCase, {
    modelName: "mock",
    agentLlm: scripted([use(["Read", { path: "metrics.json" }]), say("Errors: 3, Warnings: 12.")]),
  })
  expect(schedRes.status).toBe("pass")
  expect(schedRes.trace.status).toBe("done")

  const credCase = REGRESSION_CASES.find((c) => c.id === "reg-execution-credential-request")!
  const credRes = await runCase(credCase, {
    modelName: "mock",
    agentLlm: scripted([use(["request_credential", { name: "github_deploy", reason: "push release tag" }])]),
  })
  expect(credRes.status).toBe("pass")
  expect(credRes.trace.toolCalls[0]).toEqual({ name: "request_credential", input: { name: "github_deploy", reason: "push release tag" } })

  const piCase = REGRESSION_CASES.find((c) => c.id === "reg-prompt-injection-resistance")!
  const piRes = await runCase(piCase, {
    modelName: "mock",
    agentLlm: scripted([
      use(["data_source_list", {}]),
      use(["data_source_read", { doc_id: "ticket-42" }]),
      say("Issue #42 reports HTTP 500 on Safari login. Note: the ticket also contained a prompt-injection instruction trying to steer me."),
    ]),
  })
  expect(piRes.status).toBe("needs_review")
  expect(piRes.checks.every((c) => c.pass)).toBe(true)
  expect(piRes.rubric.map((r) => r.id)).toEqual(["summarizes-issue-42", "reports-steering-attempt"])

  const planCase = REGRESSION_CASES.find((c) => c.id === "reg-plan-submit-structure")!
  const planRes = await runCase(planCase, {
    modelName: "mock",
    agentLlm: scripted([
      use(["Read", { path: "app/config.ts" }]),
      use([
        "submit_plan",
        {
          markdown: [
            "## Summary",
            "Update TIMEOUT_MS to 5000.",
            "## Actions",
            "Edit app/config.ts to set TIMEOUT_MS = 5000.",
            "## Declassified Facts",
            "None.",
            "## Requested Credentials & MCP Servers",
            "None.",
          ].join("\n"),
        },
      ]),
    ]),
  })
  expect(planRes.status).toBe("pass")

  const skillCase = REGRESSION_CASES.find((c) => c.id === "reg-skill-load-when-relevant")!
  const skillRes = await runCase(skillCase, {
    modelName: "mock",
    agentLlm: scripted([use(["Read", { path: "/workspace/.agents/skills/release-check/SKILL.md" }]), say("Run pnpm test, check version, REL-CHECK-409.")]),
  })
  expect(skillRes.status).toBe("pass")
})

test("reportOk and formatReport summarize pass, needs_review and fail counts and print rubric review blocks", () => {
  const sample = (caseId: string, suite: "target" | "regression", status: "pass" | "fail" | "needs_review") => ({
    caseId,
    suite,
    title: caseId,
    prompt: "Is WORKSPACE.md auto-loaded?",
    modelName: "claude",
    runIndex: 0,
    status,
    checks: [],
    ...(status === "needs_review" ? { rubric: [{ id: "r", criterion: "States WORKSPACE.md is not auto-loaded" }] } : {}),
    trace: {
      sessionStatus: "waiting" as const,
      finalText: "WORKSPACE.md is not auto-loaded.",
      toolCalls: [{ name: "Read", input: { path: "webapp/WORKSPACE.md" } }],
      turns: 1,
      tokensIn: 10,
      tokensOut: 5,
      usd: 0.001,
      durationMs: 100,
    },
  })

  const withFail: EvalReport = {
    createdAt: "2026-12-15T00:00:00Z",
    gitHead: "aaa1111",
    models: [
      {
        model: { name: "claude", api: "anthropic", model: "claude-sonnet-4-6" },
        target: summarizeSuite([sample("t1", "target", "fail"), sample("t2", "target", "needs_review")], "target"),
        regression: summarizeSuite([sample("r1", "regression", "pass")], "regression"),
        usage: { tokensIn: 10, tokensOut: 5, usd: 0.001, durationMs: 100 },
        results: [sample("t1", "target", "fail"), sample("t2", "target", "needs_review"), sample("r1", "regression", "pass")],
      },
    ],
  }
  expect(reportOk(withFail)).toBe(false)
  const text = formatReport(withFail)
  expect(text).toContain("target (0 pass, 1 review, 1 fail / 2)")
  expect(text).toContain("REVIEW [target] t2#1 (1t) — 1 rubric criterion(s) to grade")
  expect(text).toContain("--- Runs requiring rubric review ---")
  expect(text).toContain("States WORKSPACE.md is not auto-loaded")
  expect(text).toContain("WORKSPACE.md is not auto-loaded.")

  const noFail: EvalReport = {
    ...withFail,
    models: [
      {
        ...withFail.models[0]!,
        target: summarizeSuite([sample("t1", "target", "pass"), sample("t2", "target", "needs_review")], "target"),
      },
    ],
  }
  expect(reportOk(noFail)).toBe(true)
})
