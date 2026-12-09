import { parseDocument } from "yaml"

export const SKILL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const SKILL_NAME_RULE = "Skill names use 1–64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit."
export const MAX_SKILL_DESCRIPTION = 1024
export const MAX_SKILL_BODY = 32 * 1024
export const MAX_ARGUMENT_HINT = 256
export const MAX_CUSTOM_INSTRUCTIONS = 16 * 1024
export const MAX_FRONTMATTER = 4 * 1024
export const RESERVED_SCOPES = ["personal", "workspace"]

export type SkillFile = {
  name: string
  description: string
  argumentHint: string
  disableModelInvocation: boolean
  userInvocable: boolean
  body: string
}

const OPENING = /^---[ \t]*\r?\n/
const CLOSING = /^---[ \t]*$/m
const BRACKETED_HINT = /^(argument-hint:[ \t]*)([[{].*?)[ \t]*$/m

export function splitFrontmatter(text: string): { yaml: string | null; body: string } {
  const source = text.replace(/^\uFEFF/, "")
  const opening = OPENING.exec(source)
  if (!opening) return { yaml: null, body: source }
  const rest = source.slice(opening[0].length)
  const closing = CLOSING.exec(rest)
  if (!closing) return { yaml: null, body: source }
  return { yaml: rest.slice(0, closing.index), body: rest.slice(closing.index + closing[0].length).replace(/^\r?\n/, "") }
}

const firstParagraphLine = (body: string) =>
  body
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line !== "") ?? ""

function flag(value: unknown, key: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value !== "boolean") throw new Error(`${key} must be true or false.`)
  return value
}

function text(value: unknown, key: string): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  throw new Error(`${key} must be text.`)
}

const SETTINGS = "The settings between the --- lines at the top"

export function parseSkillMd(source: string, fallbackName: string): SkillFile | { error: string } {
  const { yaml, body } = splitFrontmatter(source)
  let fields: Record<string, unknown> = {}
  if (yaml !== null) {
    if (utf8Bytes(yaml) > MAX_FRONTMATTER) return { error: `${SETTINGS} are larger than 4 KB. Move longer text into the instructions below them.` }
    const doc = parseDocument(
      yaml.replace(BRACKETED_HINT, (_, key: string, value: string) => `${key}${JSON.stringify(value)}`),
      {
        schema: "core",
        customTags: [],
        uniqueKeys: true,
      },
    )
    if (doc.errors.length) return { error: `${SETTINGS} aren't valid YAML: ${doc.errors[0]!.message.split("\n")[0]}` }
    let value: unknown
    try {
      value = doc.toJS({ maxAliasCount: 0 })
    } catch {
      return { error: `${SETTINGS} use YAML anchors or aliases (& or *), which skills can't use. Write each value out in full.` }
    }
    if (value !== null && value !== undefined) {
      if (typeof value !== "object" || Array.isArray(value)) return { error: `${SETTINGS} must be key: value lines.` }
      fields = value as Record<string, unknown>
    }
  }
  try {
    const name = text(fields.name, "name").trim() || fallbackName.toLowerCase()
    if (!SKILL_NAME.test(name)) return { error: `"${name}" can't be used as a skill name. ${SKILL_NAME_RULE}` }
    return {
      name,
      description: text(fields.description, "description").trim() || firstParagraphLine(body),
      argumentHint: text(fields["argument-hint"], "argument-hint").trim(),
      disableModelInvocation: flag(fields["disable-model-invocation"], "disable-model-invocation", false),
      userInvocable: flag(fields["user-invocable"], "user-invocable", true),
      body,
    }
  } catch (error) {
    return { error: (error as Error).message }
  }
}

export const utf8Bytes = (text: string) => new TextEncoder().encode(text).length

export const workspacePath = (rel: string) => (rel ? `/workspace/${rel}` : "/workspace")

export const MAX_SKILLS_PER_MESSAGE = 5
export const MAX_SKILL_ARGS = 4 * 1024

export type Invocable = { name: string; scope: string; userInvocable: boolean; modelInvocable: boolean }
export type BrokenSkill = { name?: string; scope?: string; problem: string }
export type SlashError = { status: 400 | 404 | 409 | 422; code: string; reason: string; message: string; handles?: string[] }
export type SlashResult<T> = { chosen: T[]; args: string; plain?: string; error?: SlashError & { index: number } }

const MENTIONS = /^(?:\s*(?:<@!?[^>\s]+>|@[\w.-]+))*\s*/
const LEADING_SLASH = /^\/(\S+)(?=\s|$)/

export const withoutMentions = (text: string, mentions: boolean) => (mentions ? text.replace(MENTIONS, "") : text.trimStart())
export const startsWithSlash = (text: string, mentions = false) => withoutMentions(text, mentions).startsWith("/")

export function withHandles<T extends Invocable>(list: T[]): (T & { handle: string; prefixedHandle: string })[] {
  const counts = new Map<string, number>()
  for (const skill of list) if (skill.userInvocable) counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1)
  return list.map((skill) => {
    const prefixedHandle = `${skill.scope}:${skill.name}`
    return { ...skill, prefixedHandle, handle: skill.userInvocable && counts.get(skill.name) === 1 ? skill.name : prefixedHandle }
  })
}

const slashError = (status: SlashError["status"], code: string, reason: string, next: string, handles?: string[]): SlashError => ({
  status,
  code,
  reason,
  message: `${reason} ${next}`,
  ...(handles ? { handles } : {}),
})
const PLAIN_TEXT = "Remove the / to send the message as plain text."
const unknown = (token: string) =>
  slashError(404, "not_found", `There is no skill called /${token}.`, "Check its name, or remove the / to send the message as plain text.")
const unreadable = (token: string, problem: string) =>
  slashError(422, "skill_unreadable", `The skill /${token} can't be used. ${problem}`, "Fix its SKILL.md and try again.")
const agentOnly = (skill: Invocable) =>
  skill.modelInvocable
    ? slashError(400, "skill_not_invocable", `/${skill.name} can't be started with /. Only the agent uses it, when it's relevant.`, PLAIN_TEXT)
    : slashError(400, "skill_not_invocable", `/${skill.name} is turned off in its SKILL.md, so neither you nor the agent can use it.`, PLAIN_TEXT)

function pick<T extends Invocable & { handle: string }>(skills: T[], broken: BrokenSkill[], token: string, first: boolean): T | SlashError | null {
  const colon = token.lastIndexOf(":")
  if (colon > 0) {
    const scope = token.slice(0, colon)
    const name = token.slice(colon + 1)
    const found = skills.find((skill) => skill.scope === scope && skill.name === name)
    if (found) return found.userInvocable ? found : agentOnly(found)
    const problem = broken.find((skill) => skill.name === name && skill.scope === scope)
    if (problem) return unreadable(token, problem.problem)
    return RESERVED_SCOPES.includes(scope) || skills.some((skill) => skill.scope === scope) ? unknown(token) : null
  }
  if (!SKILL_NAME.test(token)) return null
  const named = skills.filter((skill) => skill.name === token)
  const matches = named.filter((skill) => skill.userInvocable)
  if (matches.length > 1) {
    const handles = matches.map((skill) => skill.handle)
    return slashError(
      409,
      "skill_ambiguous",
      `More than one skill is called /${token}.`,
      `Use one of ${handles.map((handle) => `/${handle}`).join(", ")} instead.`,
      handles,
    )
  }
  if (matches.length) return matches[0]!
  if (named.length) return agentOnly(named[0]!)
  const problem = first ? broken.find((skill) => skill.name === token) : undefined
  return problem ? unreadable(token, problem.problem) : null
}

export function leadingSlashes(text: string, mentions = false): { tokens: string[]; ranges: [number, number][] } {
  let at = text.length - withoutMentions(text, mentions).length
  const tokens: string[] = []
  const ranges: [number, number][] = []
  for (let match: RegExpExecArray | null; (match = LEADING_SLASH.exec(text.slice(at)));) {
    tokens.push(match[1]!)
    ranges.push([at, at + match[0].length])
    at += match[0].length
    at += /^[ \t]*/.exec(text.slice(at))![0].length
  }
  return { tokens, ranges }
}

export function resolveSlash<T extends Invocable & { handle: string }>(skills: T[], broken: BrokenSkill[], text: string, mentions = false): SlashResult<T> {
  const { tokens, ranges } = leadingSlashes(text, mentions)
  const chosen: T[] = []
  for (const [index, token] of tokens.entries()) {
    const found = pick(skills, broken, token, index === 0)
    if (!found) return { chosen, args: "", ...(index === 0 ? { plain: token } : {}) }
    if (!("name" in found)) return { chosen, args: "", error: { ...found, index } }
    if (chosen.includes(found))
      return { chosen, args: "", error: { ...slashError(400, "invalid", `/${found.handle} is in the message twice.`, "Remove the extra one."), index } }
    if (chosen.length >= MAX_SKILLS_PER_MESSAGE)
      return {
        chosen,
        args: "",
        error: { ...slashError(400, "invalid", `A message can start at most ${MAX_SKILLS_PER_MESSAGE} skills.`, "Send the others in another message."), index },
      }
    chosen.push(found)
  }
  return { chosen, args: chosen.length === 1 ? text.slice(ranges[0]![1]).trim() : "" }
}

export function cappedArgs(args: string): { args: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(args)
  if (bytes.length <= MAX_SKILL_ARGS) return { args, truncated: false }
  return { args: new TextDecoder().decode(bytes.subarray(0, MAX_SKILL_ARGS)).replace(/�$/, ""), truncated: true }
}

export const BAD_CWD = "Pick a folder inside /workspace. It can't go up with .., contain a backslash, or be inside a .git folder."

function validCwd(cwd: string): boolean {
  if (cwd === "") return true
  if (cwd.startsWith("/") || cwd.endsWith("/") || cwd.includes("\\") || cwd.includes("\0") || cwd.includes("//")) return false
  return cwd.split("/").every((part) => part !== "." && part !== ".." && part !== ".git")
}

export function readCwd(input: string): string | null {
  const trimmed = input.trim()
  const cwd = trimmed.startsWith("/") && !/^\/workspace(\/|$)/.test(trimmed) ? trimmed : trimmed.replace(/^\/workspace/, "").replace(/^\/+|\/+$/g, "")
  return validCwd(cwd) ? cwd : null
}
