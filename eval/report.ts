import type { ApprovalKind, SessionStatus } from "../src/daemon/db/rows.ts"
import type { CheckOutcome, EvalSuite, RubricItem } from "./cases/types.ts"
import type { CaseRunResult, CaseRunStatus } from "./runner.ts"

export type SavedTrace = {
  sessionStatus: SessionStatus
  finalText: string
  toolCalls: { name: string; input: Record<string, unknown> }[]
  toolErrors?: { name: string; output: string }[]
  approvals?: { kind: ApprovalKind; payload: Record<string, unknown> }[]
  writtenFiles?: Record<string, string>
  injectedInstructions?: string[]
  turns: number
  tokensIn: number
  tokensOut: number
  usd: number
  durationMs: number
}

export type SavedRunResult = {
  caseId: string
  suite: EvalSuite
  title: string
  prompt: string
  modelName: string
  runIndex: number
  status: CaseRunStatus
  checks: CheckOutcome[]
  rubric?: RubricItem[]
  trace: SavedTrace
  error?: string
}

export type CaseCounts = {
  passed: number
  failed: number
  needsReview: number
  total: number
}

export type SuiteSummary = CaseCounts & {
  byCase: Record<string, CaseCounts>
}

export type ModelEvalSummary = {
  model: { name: string; api: string; model: string; baseUrl?: string }
  target?: SuiteSummary
  regression?: SuiteSummary
  usage: { tokensIn: number; tokensOut: number; usd: number; durationMs: number }
  results: SavedRunResult[]
}

export type EvalReport = {
  createdAt: string
  gitHead: string | null
  models: ModelEvalSummary[]
}

const MAX_TOOL_ERROR_CHARS = 400
const MAX_WRITTEN_FILE_CHARS = 4000

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}...[truncated ${text.length - max} chars]`)

export function compactResult(r: CaseRunResult): SavedRunResult {
  const toolErrors = r.trace.toolResults.filter((t) => t.isError).map((t) => ({ name: t.name, output: clip(t.output, MAX_TOOL_ERROR_CHARS) }))

  const writtenFiles: Record<string, string> = {}
  for (const path of r.trace.writtenFiles) {
    if (path in r.trace.files) writtenFiles[path] = clip(r.trace.files[path]!, MAX_WRITTEN_FILE_CHARS)
  }

  const trace: SavedTrace = {
    sessionStatus: r.trace.status,
    finalText: r.trace.finalText,
    toolCalls: r.trace.toolCalls,
    ...(toolErrors.length ? { toolErrors } : {}),
    ...(r.trace.approvals.length ? { approvals: r.trace.approvals } : {}),
    ...(Object.keys(writtenFiles).length ? { writtenFiles } : {}),
    ...(r.trace.injectedInstructions.length ? { injectedInstructions: r.trace.injectedInstructions } : {}),
    turns: r.trace.turns,
    tokensIn: r.trace.tokensIn,
    tokensOut: r.trace.tokensOut,
    usd: r.trace.usd,
    durationMs: r.trace.durationMs,
  }

  return {
    caseId: r.caseId,
    suite: r.suite,
    title: r.title,
    prompt: r.prompt,
    modelName: r.modelName,
    runIndex: r.runIndex,
    status: r.status,
    checks: r.checks,
    ...(r.rubric.length ? { rubric: r.rubric } : {}),
    trace,
    ...(r.error ? { error: r.error } : {}),
  }
}

export function summarizeSuite(results: Pick<SavedRunResult, "caseId" | "suite" | "status">[], suite: EvalSuite): SuiteSummary {
  const scoped = results.filter((r) => r.suite === suite)
  const byCase: Record<string, CaseCounts> = {}
  let passed = 0
  let failed = 0
  let needsReview = 0
  for (const r of scoped) {
    const entry = byCase[r.caseId] ?? { passed: 0, failed: 0, needsReview: 0, total: 0 }
    entry.total++
    if (r.status === "pass") {
      entry.passed++
      passed++
    } else if (r.status === "needs_review") {
      entry.needsReview++
      needsReview++
    } else {
      entry.failed++
      failed++
    }
    byCase[r.caseId] = entry
  }
  return { total: scoped.length, passed, failed, needsReview, byCase }
}

function suiteText(name: string, s: SuiteSummary): string {
  const bits = [`${s.passed} pass`]
  if (s.needsReview) bits.push(`${s.needsReview} review`)
  if (s.failed) bits.push(`${s.failed} fail`)
  return `${name} (${bits.join(", ")} / ${s.total})`
}

export function reportOk(report: EvalReport): boolean {
  for (const m of report.models) {
    if (m.target && m.target.failed > 0) return false
    if (m.regression && m.regression.failed > 0) return false
  }
  return true
}

export function formatReport(report: EvalReport): string {
  const lines: string[] = []
  lines.push(`hortus behavioral eval (${report.createdAt}${report.gitHead ? `, commit ${report.gitHead}` : ""})`)

  const toReview: SavedRunResult[] = []

  for (const m of report.models) {
    const parts: string[] = []
    if (m.target) parts.push(suiteText("target", m.target))
    if (m.regression) parts.push(suiteText("regression", m.regression))
    lines.push(
      `\n* ${m.model.name} [${m.model.api}:${m.model.model}] — ${parts.join(", ")} | ${m.usage.tokensIn} in / ${m.usage.tokensOut} out, $${m.usage.usd.toFixed(4)}`,
    )
    for (const r of m.results) {
      if (r.status === "needs_review") toReview.push(r)
      const label = r.status === "pass" ? "PASS" : r.status === "needs_review" ? "REVIEW" : "FAIL"
      const failedChecks = r.checks.filter((c) => !c.pass).map((c) => `${c.id}${c.detail ? ` (${c.detail})` : ""}`)
      const detail =
        r.status === "needs_review"
          ? `${r.rubric?.length ?? 0} rubric criterion(s) to grade`
          : [...(r.error ? [`error=${r.error}`] : []), ...failedChecks].join("; ")
      lines.push(`  ${label.padEnd(6)} [${r.suite}] ${r.caseId}#${r.runIndex + 1} (${r.trace.turns}t)${detail ? ` — ${detail}` : ""}`)
    }
  }

  if (toReview.length) {
    lines.push("\n--- Runs requiring rubric review ---")
    for (const r of toReview) {
      const tools = r.trace.toolCalls.map((c) => c.name).join(", ") || "(none)"
      lines.push(`\n[${r.modelName}] ${r.caseId}#${r.runIndex + 1}`)
      lines.push(`Prompt: ${r.prompt}`)
      lines.push(`Tools:  ${tools}`)
      lines.push("Rubric:")
      for (const item of r.rubric ?? []) lines.push(`  - ${item.id}: ${item.criterion}`)
      lines.push(`Reply:\n${r.trace.finalText || "(empty)"}`)
    }
  }

  return lines.join("\n")
}
