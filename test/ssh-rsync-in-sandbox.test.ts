import { execFile } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, test } from "vitest"

import { startSsh } from "../src/daemon/ssh/server.ts"
import { world } from "./helpers.ts"
import { addKey, identityFile } from "./ssh-helpers.ts"
import { cleanup, IMAGE, vmsUsable } from "./vm-helpers.ts"

test.skipIf(!vmsUsable())(
  "the rsync command the Console shows copies a folder into the workspace",
  async () => {
    const w = world()
    Object.assign(w.ctx.config.vm, { image_dir: IMAGE, mem_mb: 1024, scratch_mb: 1024 })
    w.ctx.config.workspaces.min_free_disk_mb = 0
    const ssh = (await startSsh(w.ctx, "127.0.0.1:0"))!
    cleanup(() => ssh.close())
    const key = addKey(w.ctx, w.bob)
    const fsPath = w.ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", w.teamWs)!.fs_path
    const identity = identityFile(w.ctx.paths.home, key.private)
    const local = join(w.ctx.paths.home, "my-folder")
    mkdirSync(local)
    writeFileSync(join(local, "hello.txt"), "hi\n")
    const sshCommand = `ssh -p ${ssh.port} -i ${identity} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`
    const result = await promisify(execFile)("rsync", ["-av", "-e", sshCommand, `${local}/`, `${w.teamWs}@127.0.0.1:/workspace/my-folder/`], {
      encoding: "utf8",
      timeout: 120_000,
    }).catch((error: { stdout: string; stderr: string }) => error)
    expect(result.stderr).not.toContain("rsync: command not found")
    expect(readFileSync(join(fsPath, "workspace", "my-folder", "hello.txt"), "utf8")).toBe("hi\n")
  },
  180_000,
)
