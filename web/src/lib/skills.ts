import { splitFrontmatter, workspacePath, type BrokenSkill } from "@shared/skills"
import { useRemote } from "@/hooks/use-remote"
import { encodePath } from "./api"
import type { DiscoveredSkill, ID, PersonalSkill, SessionContext, WorkspaceFolder, WorkspaceSkills } from "./types"

export function loadedFromWorkspace({ snapshot, invoked, attached }: SessionContext) {
  const atStart = snapshot?.instructions.map((file) => file.path) ?? []
  const listed = snapshot?.index ?? []
  const read = new Set([...atStart, ...attached])
  return {
    atStart,
    listed,
    read,
    later: attached.filter((path) => !listed.includes(path) && !atStart.includes(path)),
    skills: new Set([...(snapshot?.skills ?? []), ...invoked].filter((skill) => skill.source === "workspace").map((skill) => skill.path)).size,
  }
}

export const relPath = (path: string) => path.replace(/^\/workspace(\/|$)/, "")

export function workspaceFileUrl(workspaceId: ID, path: string): string {
  const rel = relPath(path)
  return rel ? `/w/${workspaceId}/files/${encodePath(rel)}` : `/w/${workspaceId}/files`
}

export const instructionsUrl = (workspaceId: ID, cwd = "") => `/w/${workspaceId}/instructions${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`

export const skillLabel = (skill: Pick<DiscoveredSkill, "userInvocable" | "handle" | "name">) => (skill.userInvocable ? `/${skill.handle}` : skill.name)

export function skillLocation(skill: { source: DiscoveredSkill["source"]; path?: string | null }): string {
  if (skill.source === "personal" || !skill.path) return "Personal"
  return workspacePath(relPath(skill.path).replace(/\/?\.(agents|claude)\/skills\/[^/]+\/SKILL\.md$/, ""))
}

export const brokenSkills = (view: WorkspaceSkills | undefined): BrokenSkill[] =>
  (view?.problems ?? []).flatMap((problem) => (problem.name ? [{ name: problem.name, scope: problem.scope, problem: problem.problem }] : []))

const skillsUrl = (workspaceId: ID, cwd: string, diagnostics: boolean) =>
  `/api/workspaces/${workspaceId}/skills?cwd=${encodeURIComponent(cwd)}${diagnostics ? "&diagnostics=true" : ""}`

export const useWorkspaceSkills = (workspaceId: ID | null, cwd: string, options: { diagnostics?: boolean; live?: boolean } = {}) =>
  useRemote<WorkspaceSkills>(workspaceId === null ? null : skillsUrl(workspaceId, cwd, !!options.diagnostics), { live: options.live ?? true })

export function useWorkspaceFolders(workspaceId: ID | null): WorkspaceFolder[] | undefined {
  return useRemote<{ folders: WorkspaceFolder[] }>(workspaceId === null ? null : `/api/workspaces/${workspaceId}/folders`, { live: false }).data?.folders
}

export type SkillText = { raw: string; body: string }

const asText = (res: Response) => res.text()

export const useWorkspaceFileText = (workspaceId: ID, path: string | null) =>
  useRemote<string>(path === null ? null : `/api/workspaces/${workspaceId}/files/${encodePath(relPath(path))}`, { live: false, read: asText })

export function useSkillText(target: { workspaceId: ID; path: string } | { personalId: ID } | null): {
  text: SkillText | undefined
  failure: string | undefined
} {
  const inWorkspace = target && "path" in target ? target : null
  const file = useWorkspaceFileText(inWorkspace?.workspaceId ?? "", inWorkspace?.path ?? null)
  const personalId = target && "personalId" in target ? target.personalId : null
  const personal = useRemote<PersonalSkill>(personalId ? `/api/me/skills/${personalId}` : null, { live: false })
  if (personalId) return { text: personal.data && { raw: personal.data.bodyMd, body: personal.data.bodyMd }, failure: personal.failure?.error }
  return { text: file.data === undefined ? undefined : { raw: file.data, body: splitFrontmatter(file.data).body }, failure: file.failure?.error }
}
