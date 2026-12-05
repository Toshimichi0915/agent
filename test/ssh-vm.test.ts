import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { startSsh } from "../src/daemon/ssh/server.ts"
import { stopShells } from "../src/daemon/ssh/shells.ts"
import { world } from "./helpers.ts"
import { addKey, closed, run, sshConnect } from "./ssh-helpers.ts"
import { cleanup, IMAGE, vmsUsable } from "./vm-helpers.ts"

async function vmWorld() {
  const w = world()
  Object.assign(w.ctx.config.vm, { image_dir: IMAGE, mem_mb: 1024, scratch_mb: 1024 })
  w.ctx.config.workspaces.min_free_disk_mb = 0
  const ssh = (await startSsh(w.ctx, "127.0.0.1:0"))!
  cleanup(() => ssh.close())
  const key = addKey(w.ctx, w.bob)
  const fsPath = w.ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", w.teamWs)!.fs_path
  return { ...w, ssh, key, fsPath, connect: () => sshConnect(ssh.port, w.teamWs, key.private, { readyTimeout: 60_000 }) }
}

test.skipIf(!vmsUsable())(
  "a shell sandbox runs as the agent user in /workspace with the member's own persistent home folder",
  async () => {
    const w = await vmWorld()
    writeFileSync(join(w.fsPath, "workspace", "README"), "shared\n")
    const ssh = await w.connect()
    const who = await run(
      ssh,
      "id -u; pwd; echo $HOME; cat README; ls -a ~; echo kept > ~/note; echo made > made.txt; test -e /run/hortus-secrets || echo no-secrets",
    )
    expect(who.stdout.split("\n").slice(0, 4)).toEqual(["1000", "/workspace", "/home/agent", "shared"])
    expect(who.stdout).toContain(".bashrc")
    expect(who.stdout).toContain("no-secrets")
    expect(readFileSync(join(w.fsPath, "workspace", "made.txt"), "utf8")).toBe("made\n")
    const home = join(w.ctx.workspacesRoot(), ".shell_homes", w.teamWs, w.bob.id)
    expect(readFileSync(join(home, "note"), "utf8")).toBe("kept\n")

    const terminal = await run(ssh, null, { pty: true, input: "echo term=$TERM; exit\n" })
    expect(terminal.stdout).toContain("term=xterm-256color")

    expect((await run(ssh, "pkill -TERM -x hortus-exec; pkill -TERM -x node; nohup sleep 300 >/dev/null 2>&1 & echo started")).stdout).toBe("started\n")
    expect((await run(ssh, "pgrep -x sleep >/dev/null && echo still-running")).stdout).toBe("still-running\n")

    const sftp = await new Promise<import("ssh2").SFTPWrapper>((resolve, reject) => ssh.sftp((error, s) => (error ? reject(error) : resolve(s))))
    const listed = await new Promise<string[]>((resolve, reject) =>
      sftp.readdir("/workspace", (error, list) => (error ? reject(error) : resolve(list.map((e) => e.filename)))),
    )
    expect(listed).toEqual(expect.arrayContaining(["README", "made.txt"]))

    const gone = closed(ssh)
    stopShells(w.ctx, () => true, "test")
    await gone
    const again = await w.connect()
    expect((await run(again, "cat ~/note; pgrep -x sleep || echo fresh")).stdout).toBe("kept\nfresh\n")
  },
  180_000,
)

test.skipIf(!vmsUsable() || spawnSync("ssh-agent", ["-h"]).error !== undefined)(
  "agent forwarding lets the sandbox use the keys in the person's own ssh-agent",
  async () => {
    const w = await vmWorld()
    const socket = join(w.ctx.paths.home, "agent.sock")
    const agent = spawn("ssh-agent", ["-D", "-a", socket], { stdio: "ignore" })
    cleanup(() => agent.kill())
    await expect.poll(() => existsSync(socket)).toBe(true)
    const keyFile = join(w.ctx.paths.home, "id_test")
    writeFileSync(keyFile, w.key.private, { mode: 0o600 })
    expect(spawnSync("ssh-add", [keyFile], { env: { ...process.env, SSH_AUTH_SOCK: socket } }).status).toBe(0)
    const forwarded = await sshConnectWithAgent(w, socket)
    const listed = await run(forwarded, "ssh-add -l")
    expect(listed.code).toBe(0)
    expect(listed.stdout).toContain("ED25519")
    const plain = await w.connect()
    expect((await run(plain, "echo ${SSH_AUTH_SOCK:-none}")).stdout).toBe("none\n")
  },
  180_000,
)

function sshConnectWithAgent(w: Awaited<ReturnType<typeof vmWorld>>, socket: string) {
  return sshConnect(w.ssh.port, w.teamWs, w.key.private, { agent: socket, agentForward: true, readyTimeout: 60_000 })
}
