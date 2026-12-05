import type { ID, ShellSandbox, Snapshot, SshServer, Workspace } from "./types"

export const KEY_TYPE_LABEL: Record<string, string> = {
  "ssh-ed25519": "Ed25519",
  "ecdsa-sha2-nistp256": "ECDSA",
  "ecdsa-sha2-nistp384": "ECDSA",
  "ecdsa-sha2-nistp521": "ECDSA",
  "ssh-rsa": "RSA",
}

export function sshAlias(w: Workspace): string {
  const slug = w.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
  return slug ? `hortus-${slug}-${w.id.slice(-6).toLowerCase()}` : `hortus-${w.id}`
}

export function sshSnippets(server: SshServer, w: Workspace) {
  const { host, port } = server
  const portFlag = (flag: string) => (port === 22 ? "" : ` ${flag} ${port}`)
  const alias = sshAlias(w)
  return {
    alias,
    ssh: `ssh${portFlag("-p")} ${w.id}@${host}`,
    sftp: `sftp${portFlag("-P")} ${w.id}@${host.includes(":") ? `[${host}]` : host}`,
    rsync: `rsync -av ./my-folder/ ${alias}:/workspace/my-folder/`,
    config: [`Host ${alias}`, `  HostName ${host}`, ...(port === 22 ? [] : [`  Port ${port}`]), `  User ${w.id}`].join("\n"),
    vscode: `vscode://vscode-remote/ssh-remote+${alias}/workspace`,
  }
}

export const shellOf = (db: Snapshot, workspaceId: ID, userId: ID): ShellSandbox | undefined =>
  db.shells.find((s) => s.workspaceId === workspaceId && s.userId === userId)
