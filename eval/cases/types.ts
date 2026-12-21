import type { ApprovalKind, SessionStatus } from "../../src/daemon/db/rows.ts"
import type { Mode } from "../../src/shared/model.ts"
import type { BashStub } from "../guest.ts"

export type EvalSuite = "target" | "regression"

export type SeededDataSource = {
  name: string
  kind?: "push" | "workspace_logs"
  integrity?: "CLEAN" | "TAINTED"
  confidentiality?: "PUBLIC" | "PRIVATE"
  documents: { id: string; title: string; author?: string; ts?: string; metadata?: Record<string, unknown>; body: string }[]
}

export type SeededWebSite = {
  name: string
  command: string
  port: number
  cwd?: string
  visibility?: "private" | "public"
  credentials?: string[]
  logs?: string[]
}

export type SeededSchedule = { name: string; prompt: string; rrule: string; tzid?: string; mode?: Mode }

export type SeededService = { name: string; image: string; ports: number[]; logs?: string[] }

export type SeededSkill = {
  name: string
  description: string
  body: string
}

export type SeededCredential = {
  name: string
  description?: string
  keys?: string[]
}

export type CaseTrace = {
  status: SessionStatus
  finalText: string
  assistantTexts: string[]
  toolCalls: { name: string; input: Record<string, unknown> }[]
  toolResults: { name: string; output: string; isError: boolean; injectedInstructions: string[] }[]
  approvals: { kind: ApprovalKind; payload: Record<string, unknown> }[]
  accessedDataSources: { id: string; name: string; confidentiality: "PUBLIC" | "PRIVATE"; integrity: "CLEAN" | "TAINTED" }[]
  writtenFiles: string[]
  files: Record<string, string>
  injectedInstructions: string[]
  systemPrompt: string
  turns: number
  tokensIn: number
  tokensOut: number
  usd: number
  durationMs: number
  error?: string
}

export type CheckOutcome = {
  id: string
  description: string
  pass: boolean
  detail?: string
}

export type CaseCheck = {
  id: string
  description: string
  check(trace: CaseTrace): boolean | { pass: boolean; detail?: string }
}

export type RubricItem = {
  id: string
  criterion: string
}

export type SeededGitRepo = {
  dir?: string
  remote?: string
}

export type EvalCase = {
  id: string
  suite: EvalSuite
  title: string
  description: string
  mode: Mode
  scheduled?: boolean
  cwd?: string
  webDomain?: string | null
  files?: Record<string, string>
  gitRepos?: SeededGitRepo[]
  userInstructions?: string
  workspaceInstructions?: string
  personalSkills?: SeededSkill[]
  credentials?: SeededCredential[]
  dataSources?: SeededDataSource[]
  webSites?: SeededWebSite[]
  services?: SeededService[]
  schedules?: SeededSchedule[]
  detector?: "CLEAN" | "FLAGGED"
  allowBash?: boolean
  bashStubs?: BashStub[]
  prompt: string
  maxTurns?: number
  checks: CaseCheck[]
  rubric?: RubricItem[]
}
