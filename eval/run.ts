import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { Command } from "commander"

import { TARGET_CASES as AGENTS_MD_CASES } from "./cases/agents-md.ts"
import { DATA_SOURCE_SEARCH_CASES } from "./cases/data-source-search.ts"
import { REGRESSION_CASES } from "./cases/regression.ts"
import { SERVICES_CASES } from "./cases/services.ts"
import { SETTING_CHANGE_CASES } from "./cases/setting-changes.ts"
import { SKILLS_AND_MODES_CASES } from "./cases/skills-and-modes.ts"
import type { EvalCase, EvalSuite } from "./cases/types.ts"
import { CONFIG_EXAMPLE, createEvalLlm, loadEvalConfig } from "./models.ts"
import { compactResult, formatReport, reportOk, summarizeSuite, type EvalReport, type ModelEvalSummary } from "./report.ts"
import { runCase } from "./runner.ts"

const TARGET_CASES: EvalCase[] = [...AGENTS_MD_CASES, ...SKILLS_AND_MODES_CASES, ...DATA_SOURCE_SEARCH_CASES, ...SERVICES_CASES, ...SETTING_CHANGE_CASES]

const ALL_SUITES: readonly EvalSuite[] = ["target", "regression"]

function parseSuites(raw: string | undefined): Set<EvalSuite> {
  if (!raw) return new Set(ALL_SUITES)
  const out = new Set<EvalSuite>()
  for (const token of raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)) {
    if (!ALL_SUITES.includes(token as EvalSuite)) {
      throw new Error(`Unknown suite "${token}". Choose from: ${ALL_SUITES.join(", ")}.`)
    }
    out.add(token as EvalSuite)
  }
  if (!out.size) throw new Error("At least one suite must be selected.")
  return out
}

function gitHead(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null
  } catch {
    return null
  }
}

async function runPool<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await worker(items[idx]!)
    }
  })
  await Promise.all(workers)
  return results
}

function filterCases(cases: EvalCase[], rawFilter: string | undefined): EvalCase[] {
  if (!rawFilter) return cases
  const terms = rawFilter
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  if (!terms.length) return cases
  return cases.filter((c) => terms.some((t) => c.id.toLowerCase().includes(t)))
}

async function main() {
  const program = new Command()
    .name("hortus-eval")
    .description("Run behavioral LLM test cases (target and regression suites) across one or more models")
    .option("--only <suites>", `comma-separated suites (${ALL_SUITES.join(",")})`)
    .option("-m, --model <spec>", "model to evaluate ([name=]provider:model[@baseUrl]); repeatable", (v, acc: string[]) => [...acc, v], [])
    .option("-c, --config <path>", "JSON config file listing models (or set EVAL_CONFIG)")
    .option("-r, --runs <n>", "repetitions per model and case", "1")
    .option("--concurrency <n>", "max concurrent case runs", "3")
    .option("--case <filter>", "comma-separated case id substrings to run")
    .option("--timeout <ms>", "per-case timeout in milliseconds", "120000")
    .option("--out <path>", "write compact JSON report to this path (default: .tmp/eval/run-<timestamp>.json)")
    .option("--no-out", "do not write a JSON report file")
    .option("--list", "list all behavioral test cases without calling any LLM")
    .option("--print-config-example", "print a multi-model JSON config example")

  program.parse()
  const opts = program.opts<{
    only?: string
    model: string[]
    config?: string
    runs: string
    concurrency: string
    case?: string
    timeout: string
    out?: string | false
    list?: boolean
    printConfigExample?: boolean
  }>()

  if (opts.printConfigExample) {
    console.log(JSON.stringify(CONFIG_EXAMPLE, null, 2))
    return
  }

  const selected = parseSuites(opts.only)
  const targetCases = filterCases(TARGET_CASES, opts.case)
  const regressionCases = filterCases(REGRESSION_CASES, opts.case)

  if (opts.list) {
    console.log("Target cases:")
    for (const c of targetCases) console.log(`  - ${c.id}: ${c.title}`)
    console.log("\nRegression cases:")
    for (const c of regressionCases) console.log(`  - ${c.id}: ${c.title}`)
    return
  }

  const runs = Math.max(1, Number.parseInt(opts.runs, 10) || 1)
  const concurrency = Math.max(1, Number.parseInt(opts.concurrency, 10) || 3)
  const timeoutMs = Math.max(5_000, Number.parseInt(opts.timeout, 10) || 120_000)

  const config = loadEvalConfig({ configPath: opts.config, models: opts.model })
  if (!config.models.length) {
    throw new Error(
      "No evaluation models configured. Pass one or more --model flags (e.g. --model anthropic:claude-sonnet-4-6 --model openai:gpt-5.4 --model gemini:gemini-2.5-pro) or --config <file> (run with --print-config-example for a template).",
    )
  }

  const casesToRun: EvalCase[] = [...(selected.has("target") ? targetCases : []), ...(selected.has("regression") ? regressionCases : [])]
  if (!casesToRun.length) throw new Error("No behavioral cases matched the given filters.")

  const modelClients = config.models.map((spec) => ({ spec, client: createEvalLlm(spec) }))
  const tasks = modelClients.flatMap((entry) =>
    casesToRun.flatMap((evalCase) => Array.from({ length: runs }, (_, runIndex) => ({ entry, evalCase, runIndex }))),
  )

  console.error(
    `Running ${casesToRun.length} case(s) x ${config.models.length} model(s) x ${runs} run(s) (${tasks.length} total, concurrency=${concurrency})...`,
  )
  const allResults = await runPool(tasks, concurrency, async ({ entry, evalCase, runIndex }) => {
    const res = await runCase(evalCase, {
      modelName: entry.spec.name,
      agentLlm: entry.client.llm,
      runIndex,
      timeoutMs,
    })
    const label = res.status === "pass" ? "PASS" : res.status === "needs_review" ? "REVIEW" : "FAIL"
    console.error(`  ${label.padEnd(6)} ${entry.spec.name} ${evalCase.id}#${runIndex + 1} (${res.trace.turns}t, ${res.trace.durationMs}ms)`)
    return res
  })

  const createdAt = new Date().toISOString()
  const report: EvalReport = {
    createdAt,
    gitHead: gitHead(),
    models: modelClients.map((entry) => {
      const results = allResults.filter((r) => r.modelName === entry.spec.name).map(compactResult)
      const summary: ModelEvalSummary = {
        model: { name: entry.spec.name, api: entry.spec.api, model: entry.spec.model, ...(entry.spec.baseUrl ? { baseUrl: entry.spec.baseUrl } : {}) },
        ...(selected.has("target") ? { target: summarizeSuite(results, "target") } : {}),
        ...(selected.has("regression") ? { regression: summarizeSuite(results, "regression") } : {}),
        usage: {
          tokensIn: results.reduce((sum, r) => sum + r.trace.tokensIn, 0),
          tokensOut: results.reduce((sum, r) => sum + r.trace.tokensOut, 0),
          usd: results.reduce((sum, r) => sum + r.trace.usd, 0),
          durationMs: results.reduce((sum, r) => sum + r.trace.durationMs, 0),
        },
        results,
      }
      return summary
    }),
  }

  console.log(formatReport(report))

  if (opts.out !== false) {
    const stamp = createdAt.replace(/[:.]/g, "-")
    const outPath = typeof opts.out === "string" ? opts.out : `.tmp/eval/run-${stamp}.json`
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(report, null, 2))
    console.error(`\nSaved report to ${outPath}`)
  }

  if (!reportOk(report)) process.exitCode = 1
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
