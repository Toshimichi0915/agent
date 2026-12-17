import type { ReadSources, SessionAccess, SessionContext } from "./model.ts"

export const wasRead = (a: Pick<SessionAccess, "kind" | "ref">) => a.kind !== "rollback" || a.ref !== "privileged"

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

export function readSources(accesses: SessionAccess[], workspaceRead: boolean, context: SessionContext): ReadSources {
  const { read, listed, skills } = loadedFromWorkspace(context)
  const anyLoaded = read.size + listed.length + skills > 0
  return {
    accesses: accesses.filter((a) => wasRead(a) && (a.confidentiality === "PRIVATE" || a.integrity === "TAINTED")),
    workspaceFiles: workspaceRead && (context.toolReads || !anyLoaded),
    autoLoaded: { files: [...read], listed, skills },
  }
}
