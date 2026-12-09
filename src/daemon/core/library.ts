import type { PersonalSkill, PersonalSkillSummary, WorkspaceFolder, WorkspaceSkills } from "../../shared/model.ts"
import {
  MAX_ARGUMENT_HINT,
  MAX_CUSTOM_INSTRUCTIONS,
  MAX_SKILL_BODY,
  MAX_SKILL_DESCRIPTION,
  SKILL_NAME,
  SKILL_NAME_RULE,
  utf8Bytes,
} from "../../shared/skills.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso } from "../crypto.ts"
import type { UserRow, UserSkillRow } from "../db/rows.ts"
import { parseCwd, WorkspaceTree } from "../engine/discovery.ts"
import { discovered } from "../engine/skills.ts"
import { conflict, invalid, notFound } from "../errors.ts"
import { accessibleWorkspace } from "./acl.ts"

export type SkillInput = {
  name: string
  description: string
  bodyMd: string
  disableModelInvocation: boolean
  userInvocable: boolean
  argumentHint: string
}

const size = (n: number) => (n >= 1024 ? `${n / 1024} KB` : `${n} bytes`)

function checkText(text: string, what: string, max: number): void {
  if (text.includes("\0")) throw invalid(`${what} can't contain a NUL character. Remove it and try again.`)
  if (utf8Bytes(text) > max) throw invalid(`${what} can be at most ${size(max)}. Shorten the text and try again.`)
}

export const skillSummary = (row: UserSkillRow): PersonalSkillSummary => ({
  id: row.id,
  name: row.name,
  description: row.description,
  disableModelInvocation: !!row.disable_model_invocation,
  userInvocable: !!row.user_invocable,
  argumentHint: row.argument_hint,
  updated: row.updated,
})

const skillView = (row: UserSkillRow): PersonalSkill => ({ ...skillSummary(row), bodyMd: row.body_md })

export function checkInstructions(text: string, what: string): string {
  checkText(text, what, MAX_CUSTOM_INSTRUCTIONS)
  return text
}

export function setMyInstructions(ctx: Ctx, actor: UserRow, text: string): void {
  checkInstructions(text, "Your custom instructions")
  ctx.db.tx(() => ctx.db.run("UPDATE users SET custom_instructions = ? WHERE id = ?", text, actor.id))
}

export const mySkill = (ctx: Ctx, actor: UserRow, id: string): PersonalSkill => skillView(own(ctx, actor, id))

function checkSkill(input: SkillInput): void {
  if (!SKILL_NAME.test(input.name)) throw invalid(`"${input.name}" can't be used as a skill name. ${SKILL_NAME_RULE}`)
  if (!input.description.trim()) throw invalid("Add a short description so you and the agent can tell when to use this skill.")
  checkText(input.description, "The description", MAX_SKILL_DESCRIPTION)
  if (!input.bodyMd.trim()) throw invalid("Write the skill's instructions before saving it.")
  checkText(input.bodyMd, "The skill's instructions", MAX_SKILL_BODY)
  checkText(input.argumentHint, "The argument hint", MAX_ARGUMENT_HINT)
}

const taken = (name: string) => conflict(`You already have a skill called ${name}. Pick another name or edit that skill instead.`)

function own(ctx: Ctx, actor: UserRow, id: string): UserSkillRow {
  const row = ctx.db.get<UserSkillRow>("SELECT * FROM user_skills WHERE id = ? AND user_id = ?", id, actor.id)
  if (!row) throw notFound("That skill")
  return row
}

export function createSkill(ctx: Ctx, actor: UserRow, input: SkillInput): string {
  checkSkill(input)
  return ctx.db.tx(() => {
    const limit = ctx.config.instructions.max_personal_skills_per_user
    const count = ctx.db.get<{ n: number }>("SELECT count(*) AS n FROM user_skills WHERE user_id = ?", actor.id)!.n
    if (count >= limit) throw conflict(`You can keep at most ${limit} personal skills. Delete one you no longer use first.`)
    if (ctx.db.get("SELECT 1 FROM user_skills WHERE user_id = ? AND name = ?", actor.id, input.name)) throw taken(input.name)
    const id = newId("sk")
    const now = nowIso()
    ctx.db.run(
      `INSERT INTO user_skills (id, user_id, name, description, body_md, disable_model_invocation, user_invocable, argument_hint, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actor.id,
      input.name,
      input.description,
      input.bodyMd,
      Number(input.disableModelInvocation),
      Number(input.userInvocable),
      input.argumentHint,
      now,
      now,
    )
    return id
  })
}

export function updateSkill(ctx: Ctx, actor: UserRow, id: string, input: SkillInput): void {
  checkSkill(input)
  ctx.db.tx(() => {
    own(ctx, actor, id)
    if (ctx.db.get("SELECT 1 FROM user_skills WHERE user_id = ? AND name = ? AND id != ?", actor.id, input.name, id)) throw taken(input.name)
    ctx.db.run(
      `UPDATE user_skills SET name = ?, description = ?, body_md = ?, disable_model_invocation = ?, user_invocable = ?, argument_hint = ?, updated = ?
       WHERE id = ?`,
      input.name,
      input.description,
      input.bodyMd,
      Number(input.disableModelInvocation),
      Number(input.userInvocable),
      input.argumentHint,
      nowIso(),
      id,
    )
  })
}

export function deleteSkill(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    own(ctx, actor, id)
    ctx.db.run("DELETE FROM user_skills WHERE id = ?", id)
  })
}

export async function workspaceSkills(
  ctx: Ctx,
  actor: UserRow,
  workspaceId: string,
  query: { cwd?: string; q?: string; diagnostics?: boolean },
): Promise<WorkspaceSkills> {
  const w = accessibleWorkspace(ctx, actor, workspaceId)
  return discovered(ctx, actor.id, w, parseCwd(query.cwd ?? ""), query)
}

export async function workspaceFolders(ctx: Ctx, actor: UserRow, workspaceId: string): Promise<WorkspaceFolder[]> {
  const tree = await WorkspaceTree.open(accessibleWorkspace(ctx, actor, workspaceId), ctx.config.instructions)
  return tree ? (await tree.survey()).folders : []
}
