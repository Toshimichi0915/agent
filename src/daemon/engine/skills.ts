import { capText } from "../../shared/exec.ts"
import type { DiscoveredSkill, InstructionFile, SkillInvocation, SkillSource, WorkspaceSkills } from "../../shared/model.ts"
import { cappedArgs, resolveSlash, startsWithSlash, withHandles, workspacePath, type BrokenSkill, type SlashError } from "../../shared/skills.ts"
import type { Ctx } from "../context.ts"
import { appendEvent, getSession } from "../core/sessions.ts"
import type { SessionRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError } from "../errors.ts"
import { scanWorkspace, WorkspaceTree, type FoundFile, type WorkspaceScan } from "./discovery.ts"
import { attachedFrom, hideSessionSecrets, personalSkills, snapshotNeeded, takeSnapshot, wrap } from "./instructions.ts"
import { scrubberOf } from "./scrub.ts"

export type Candidate = {
  source: SkillSource
  name: string
  scope: string
  description: string
  argumentHint: string
  userInvocable: boolean
  modelInvocable: boolean
  body: string
  path?: string
  dir?: string
}
type Handled = Candidate & { handle: string; prefixedHandle: string }
export type Invocation = { skill: Handled; args: string }

export function candidates(ctx: Ctx, actor: string | null, scan: WorkspaceScan): Candidate[] {
  return [
    ...personalSkills(ctx, actor).map((row) => ({
      source: "personal" as const,
      name: row.name,
      scope: "personal",
      description: row.description,
      argumentHint: row.argument_hint,
      userInvocable: !!row.user_invocable,
      modelInvocable: !row.disable_model_invocation,
      body: row.body_md,
    })),
    ...scan.skills.map((skill) => ({
      source: "workspace" as const,
      name: skill.name,
      scope: skill.scope || "workspace",
      description: skill.description,
      argumentHint: skill.argumentHint,
      userInvocable: skill.userInvocable,
      modelInvocable: !skill.disableModelInvocation,
      body: skill.body,
      path: skill.path,
      dir: skill.dir,
    })),
  ]
}

const broken = (scan: WorkspaceScan): BrokenSkill[] =>
  scan.problems.flatMap((problem) => (problem.name ? [{ name: problem.name, scope: problem.scope || "workspace", problem: problem.problem }] : []))

export function shellWords(text: string): string[] {
  const words: string[] = []
  let word = ""
  let started = false
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quote === "'") {
      if (c === "'") quote = null
      else word += c
    } else if (quote === '"') {
      if (c === '"') quote = null
      else if (c === "\\" && '"\\$`'.includes(text[i + 1] ?? "")) word += text[++i]
      else word += c
    } else if (c === "'" || c === '"') {
      quote = c
      started = true
    } else if (c === "\\" && i + 1 < text.length) {
      word += text[++i]
      started = true
    } else if (/\s/.test(c)) {
      if (started) words.push(word)
      word = ""
      started = false
    } else {
      word += c
      started = true
    }
  }
  if (started) words.push(word)
  return words
}

export function expandSkill(ctx: Ctx, sessionId: string, skill: Candidate, args: string): string {
  const { args: given, truncated: long } = cappedArgs(args)
  const words = shellWords(given)
  const dir = skill.dir ? workspacePath(skill.dir) : ""
  let placed = false
  let body = skill.body.replace(/\$\{CLAUDE_SKILL_DIR\}|\$ARGUMENTS|\$([1-9])/g, (token, n: string | undefined) => {
    if (token === "${CLAUDE_SKILL_DIR}") return dir
    placed = true
    return n ? (words[Number(n) - 1] ?? "") : given
  })
  if (given && !placed) body += `\n\n${wrap("skill-arguments", {}, given)}`
  if (long) body += "\n\n[The arguments were shortened to 4 KB here. The person's whole message is above.]"
  const scrubbed = scrubberOf(ctx, sessionId).scrub(body)
  const cap = (ctx.config.instructions.skill_body_kb + 4) * 1024
  const cut = capText(scrubbed, 0, cap)
  return cut === scrubbed || !skill.path ? cut : `${cut}\n[This skill was shortened. Use Read on ${workspacePath(skill.path)} to see all of it.]`
}

export async function skillAncestors(w: WorkspaceRow, limits: Ctx["config"]["instructions"], invocations: Invocation[]): Promise<Map<string, FoundFile[]>> {
  const found = new Map<string, FoundFile[]>()
  const dirs = invocations.flatMap((invocation) => invocation.skill.dir ?? [])
  if (!dirs.length) return found
  const tree = await WorkspaceTree.open(w, limits)
  if (!tree) return found
  for (const dir of dirs) {
    const files: FoundFile[] = []
    for (const ancestor of await tree.ancestors(dir)) {
      const file = await tree.instruction(ancestor)
      if (file) files.push(file)
    }
    found.set(dir, files)
  }
  return found
}

export function recordInvocations(ctx: Ctx, session: SessionRow, invocations: Invocation[], ancestors: Map<string, FoundFile[]>): void {
  if (invocations.length) hideSessionSecrets(ctx, session)
  for (const { skill, args } of invocations) {
    const shown = cappedArgs(args)
    const invoked: SkillInvocation = {
      source: skill.source,
      name: skill.name,
      handle: skill.handle,
      ...(skill.path ? { path: workspacePath(skill.path), dir: workspacePath(skill.dir!) } : {}),
      args: shown.args,
      ...(shown.truncated ? { argsTruncated: true } : {}),
      bodyMd: expandSkill(ctx, session.id, skill, args),
    }
    const injected: InstructionFile[] = skill.dir ? attachedFrom(ctx, session.id, ancestors.get(skill.dir) ?? []) : []
    appendEvent(ctx, session, "skill_invocation", {
      skill: invoked,
      ...(session.current_actor_user_id ? { userId: session.current_actor_user_id } : {}),
      ...(injected.length ? { injectedInstructions: injected } : {}),
    })
    if (skill.source === "workspace" && session.mode === "plan") ctx.db.run("UPDATE sessions SET workspace_read = 1 WHERE id = ?", session.id)
  }
}

export async function discovered(
  ctx: Ctx,
  actor: string | null,
  w: WorkspaceRow,
  cwd: string,
  options: { q?: string; diagnostics?: boolean } = {},
): Promise<WorkspaceSkills> {
  const scan = await scanWorkspace(w, ctx.config.instructions, cwd)
  const q = options.q ?? ""
  const query = q.trim().toLowerCase()
  const skills: DiscoveredSkill[] = withHandles(candidates(ctx, actor, scan))
    .filter((skill) => !query || skill.name.includes(query) || skill.handle.includes(query) || skill.description.toLowerCase().includes(query))
    .map((skill) => ({
      source: skill.source,
      name: skill.name,
      scope: skill.scope,
      handle: skill.handle,
      prefixedHandle: skill.prefixedHandle,
      description: skill.description,
      argumentHint: skill.argumentHint,
      path: skill.path ? workspacePath(skill.path) : null,
      userInvocable: skill.userInvocable,
      modelInvocable: skill.modelInvocable,
    }))
  return {
    cwd: scan.cwd,
    cwdMissing: scan.cwdMissing,
    instructions: scan.instructions.map((file) => ({ path: workspacePath(file.path), bytes: file.bytes })),
    otherInstructions: scan.index.map(workspacePath),
    skills,
    problems: scan.problems.map((problem) => ({
      path: workspacePath(problem.path),
      problem: problem.problem,
      ...(problem.name ? { name: problem.name, scope: problem.scope || "workspace" } : {}),
    })),
    ...(options.diagnostics ? { laterInstructions: await laterInstructions(w, ctx.config.instructions, scan) } : {}),
  }
}

async function laterInstructions(w: WorkspaceRow, limits: Ctx["config"]["instructions"], scan: WorkspaceScan): Promise<string[]> {
  const tree = await WorkspaceTree.open(w, limits)
  if (!tree) return []
  const known = new Set([...scan.instructions.map((file) => file.path), ...scan.index])
  return (await tree.survey()).instructions.filter((path) => !known.has(path)).map(workspacePath)
}

export type Prepared = { scan: WorkspaceScan; invocations: Invocation[]; ancestors: Map<string, FoundFile[]> }

export function invocationsFor(ctx: Ctx, actor: string, scan: WorkspaceScan, text: string, mentions = false): Invocation[] | SlashError {
  if (!startsWithSlash(text, mentions)) return []
  const { chosen, args, error } = resolveSlash(withHandles(candidates(ctx, actor, scan)), broken(scan), text, mentions)
  return error ?? chosen.map((skill) => ({ skill, args }))
}

export async function preparedWith(ctx: Ctx, w: WorkspaceRow, scan: WorkspaceScan, invocations: Invocation[] = []): Promise<Prepared> {
  return { scan, invocations, ancestors: await skillAncestors(w, ctx.config.instructions, invocations) }
}

export async function prepareSkills(
  ctx: Ctx,
  w: WorkspaceRow,
  turn: { session: SessionRow | null; cwd: string; actor: string; text: string; mentions?: boolean; noSkills?: boolean },
): Promise<Prepared | null> {
  if (!turn.noSkills && startsWithSlash(turn.text, turn.mentions)) {
    const scan = await scanWorkspace(w, ctx.config.instructions, turn.cwd)
    const found = invocationsFor(ctx, turn.actor, scan, turn.text, turn.mentions)
    if (!Array.isArray(found)) throw new ApiError(found.status, found.code, found.message, found.handles && { handles: found.handles })
    return preparedWith(ctx, w, scan, found)
  }
  if (turn.session && !snapshotNeeded(ctx, turn.session, turn.actor)) return null
  return preparedWith(ctx, w, await scanWorkspace(w, ctx.config.instructions, turn.cwd))
}

export function startTurn(ctx: Ctx, sessionId: string, w: WorkspaceRow, prepared: Prepared | null, persist: () => void): void {
  const before = getSession(ctx, sessionId)!
  if (prepared && snapshotNeeded(ctx, before)) takeSnapshot(ctx, before, w, prepared.scan)
  persist()
  if (prepared) recordInvocations(ctx, getSession(ctx, sessionId)!, prepared.invocations, prepared.ancestors)
}
