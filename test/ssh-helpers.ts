import { execFile } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { duplexPair, type Duplex } from "node:stream"
import { promisify } from "node:util"
import ssh2, { type Client, type ConnectConfig } from "ssh2"

import type { Ctx } from "../src/daemon/context.ts"
import { newId, nowIso } from "../src/daemon/crypto.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { generateEd25519, parsePublicKey } from "../src/daemon/ssh/keys.ts"
import { startSsh } from "../src/daemon/ssh/server.ts"
import type { Vm, VmSpec } from "../src/daemon/vm/vm.ts"
import { serveShell } from "../src/exec/shell.ts"
import { world } from "./helpers.ts"
import { portOf } from "./login-helpers.ts"
import { cleanup } from "./vm-helpers.ts"

export const SFTP_SERVER = ["/usr/lib/openssh/sftp-server", "/usr/lib/ssh/sftp-server"].find((path) => existsSync(path)) ?? "/usr/lib/openssh/sftp-server"

export type FakeShellVm = { spec: VmSpec; destroyed: boolean; host: Duplex; guest: Duplex; exit(): void }
export type TestKey = { id: string; private: string; public: string }

export function fakeShellVms(ctx: Ctx): FakeShellVm[] {
  const booted: FakeShellVm[] = []
  ctx.bootVm = async (spec) => {
    let exit = () => {}
    const exited = new Promise<void>((resolve) => (exit = resolve))
    const [host, guest] = duplexPair()
    const agentDir = join(spec.home!, "..", `agent-${booted.length}`)
    mkdirSync(join(agentDir, ".."), { recursive: true })
    const guestShell = serveShell(portOf(guest), {
      cwd: join(spec.share!, "workspace"),
      sftpServer: SFTP_SERVER,
      agentDir,
      env: { PATH: process.env.PATH, HOME: spec.home, LANG: "C.UTF-8" },
    })
    const record: FakeShellVm = { spec, destroyed: false, host, guest, exit }
    booted.push(record)
    const destroy = () => {
      if (record.destroyed) return
      record.destroyed = true
      guestShell.stop()
      host.destroy()
      exit()
    }
    cleanup(destroy)
    return { id: `vm_${booted.length}`, kind: spec.kind, ssh: host, exited, exec: {}, destroy } as unknown as Vm
  }
  return booted
}

export function addKey(ctx: Ctx, user: UserRow, name = `${user.username}'s laptop`): TestKey {
  const pair = generateEd25519()
  const key = parsePublicKey(pair.public)
  const id = newId("sshk")
  ctx.db.run(
    "INSERT INTO user_ssh_keys (id, user_id, name, public_key, fingerprint, created) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    user.id,
    name,
    key.line,
    key.fingerprint,
    nowIso(),
  )
  return { id, private: pair.private, public: pair.public }
}

export function sshConnect(port: number, username: string, privateKey: string, options: Partial<ConnectConfig> = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client()
    client.on("ready", () => resolve(client)).on("error", reject)
    client.connect({ host: "127.0.0.1", port, username, privateKey, readyTimeout: 10_000, ...options })
    cleanup(() => client.end())
  })
}

export type Ran = { stdout: string; stderr: string; code: number | null; signal: string | null }

export function run(client: Client, command: string | null, options: { pty?: boolean; input?: string } = {}): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const done = (error: Error | undefined, stream: ssh2.ClientChannel) => {
      if (error) return reject(error)
      let stdout = ""
      let stderr = ""
      let code: number | null = null
      let signal: string | null = null
      stream.on("data", (chunk: Buffer) => (stdout += chunk))
      stream.stderr.on("data", (chunk: Buffer) => (stderr += chunk))
      stream.on("exit", (exitCode: number | null, exitSignal?: string) => ((code = exitCode), (signal = exitSignal ?? null)))
      stream.on("close", () => resolve({ stdout, stderr, code, signal }))
      if (options.input !== undefined) stream.end(options.input)
    }
    if (command === null) client.shell(options.pty ? { term: "xterm-256color" } : false, done)
    else client.exec(command, options.pty ? { pty: true } : {}, done)
  })
}

export async function sshWorld() {
  const w = world()
  const vms = fakeShellVms(w.ctx)
  w.ctx.config.workspaces.min_free_disk_mb = 0
  const ssh = (await startSsh(w.ctx, "127.0.0.1:0"))!
  cleanup(() => ssh.close())
  const keys = { alice: addKey(w.ctx, w.alice), bob: addKey(w.ctx, w.bob), carol: addKey(w.ctx, w.carol) }
  const connect = (key: TestKey, workspaceId: string, options: Partial<ConnectConfig> = {}) => sshConnect(ssh.port, workspaceId, key.private, options)
  return { ...w, vms, ssh, keys, connect }
}

export const closed = (client: Client) => new Promise<void>((resolve) => client.once("close", () => resolve()))

export async function openssh(
  port: number,
  identity: string,
  target: string,
  command: string,
  extra: string[] = [],
): Promise<{ stdout: string; stderr: string }> {
  const args = [
    "-p",
    String(port),
    "-i",
    identity,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    ...extra,
    target,
    command,
  ]
  return promisify(execFile)("ssh", args, { encoding: "utf8", timeout: 15_000 }).catch((error: { stdout: string; stderr: string }) => ({
    stdout: error.stdout,
    stderr: error.stderr,
  }))
}

export function identityFile(dir: string, privateKey: string): string {
  const file = join(dir, `id-${Math.random().toString(36).slice(2)}`)
  writeFileSync(file, privateKey, { mode: 0o600 })
  return file
}
