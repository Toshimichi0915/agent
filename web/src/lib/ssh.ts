import type { ID, ShellSandbox, Snapshot, Workspace } from "./types"

export const KEY_TYPE_LABEL: Record<string, string> = {
  "ssh-ed25519": "Ed25519",
  "ecdsa-sha2-nistp256": "ECDSA",
  "ecdsa-sha2-nistp384": "ECDSA",
  "ecdsa-sha2-nistp521": "ECDSA",
  "ssh-rsa": "RSA",
}

function sshAlias(w: Workspace): string {
  const slug = w.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
  return slug ? `hortus-${slug}-${w.id.slice(-6).toLowerCase()}` : `hortus-${w.id}`
}

export type SshRoute = { host: string; port: number; proxyCommand?: string; aliasSuffix?: string; hints?: string[] }

export function sshSnippets({ host, port, proxyCommand, aliasSuffix = "", hints = [] }: SshRoute, w: Workspace) {
  const flags = (portFlag: string) => `${proxyCommand ? ` -o ProxyCommand="${proxyCommand}"` : ""}${port === 22 ? "" : ` ${portFlag} ${port}`}`
  const alias = sshAlias(w) + aliasSuffix
  const config = [
    `Host ${alias}`,
    `  HostName ${host}`,
    ...(port === 22 ? [] : [`  Port ${port}`]),
    `  User ${w.id}`,
    ...(proxyCommand ? [`  ProxyCommand ${proxyCommand}`] : []),
    ...hints.map((hint) => `  # ${hint}`),
  ]
  return {
    alias,
    ssh: `ssh${flags("-p")} ${w.id}@${host}`,
    sftp: `sftp${flags("-P")} ${w.id}@${host.includes(":") ? `[${host}]` : host}`,
    rsync: `rsync -av ./my-folder/ ${alias}:/workspace/my-folder/`,
    config: config.join("\n"),
    vscode: `vscode://vscode-remote/ssh-remote+${alias}/workspace`,
  }
}

export const shellOf = (db: Snapshot, workspaceId: ID, userId: ID): ShellSandbox | undefined =>
  db.shells.find((s) => s.workspaceId === workspaceId && s.userId === userId)
