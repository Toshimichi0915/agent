import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"

import { Runtime } from "../src/daemon/runtime.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { writeConfig } from "./helpers.ts"
import { IMAGE, PROJECT, tempDir, vmsUsable } from "./temp-helpers.ts"

const alive = (pid: number) => existsSync(`/proc/${pid}`) && !readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.startsWith("Z")

const leftovers: number[] = []
afterEach(() => {
  for (const pid of leftovers.splice(0)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      /* already gone */
    }
  }
})

test("destroyAllVms (what hortusd's shutdown runs right before process.exit) stops a booted Inspect VM in the same tick", () => {
  const runtime = new Runtime()
  let destroyed = false
  const vm = { destroy: () => (destroyed = true), exited: new Promise<void>(() => {}) } as unknown as Vm
  runtime.inspectVms.set("w1", { vm: Promise.resolve(vm), booted: vm, lastUsed: Date.now(), busy: 0, timer: null })
  runtime.destroyAllVms()
  expect(destroyed).toBe(true)
})

describe.skipIf(!vmsUsable())("daemon shutdown with a real Inspect VM", { timeout: 120_000 }, () => {
  test("an Inspect VM that served a git status does not outlive hortusd's SIGTERM shutdown", () => {
    const home = tempDir("h-")
    writeConfig(home, {})
    const src = join(PROJECT, "src/daemon")
    const script = `
      import { createContext } from ${JSON.stringify(join(src, "context.ts"))}
      import { getUser } from ${JSON.stringify(join(src, "core/acl.ts"))}
      import { createWorkspace } from ${JSON.stringify(join(src, "core/workspaces.ts"))}
      import { gitInspect } from ${JSON.stringify(join(src, "core/inspect.ts"))}
      const ctx = createContext(${JSON.stringify(home)})
      ctx.config.vm.image_dir = ${JSON.stringify(IMAGE)}
      ctx.config.vm.mem_mb = 1024
      ctx.config.vm.scratch_mb = 1024
      ctx.config.workspaces.root_dir = ${JSON.stringify(join(home, "workspaces"))}
      ctx.config.workspaces.min_free_disk_mb = 0
      ctx.db.run("INSERT INTO users (id, username, role, created) VALUES ('u_root', 'root', 'system_admin', ?)", new Date().toISOString())
      const root = getUser(ctx, "u_root")
      const id = createWorkspace(ctx, root, { name: "w", ownerKind: "user", ownerId: root.id })
      await gitInspect(ctx, root, id, ".", "status")
      // hortusd's shutdown() (src/daemon/main.ts): closeStreams, destroyAllVms, close servers and db, exit
      ctx.runtime.closeStreams(() => true)
      ctx.runtime.destroyAllVms()
      ctx.db.close()
      process.exit(0)
    `
    const child = spawnSync(process.execPath, ["--input-type=module", "--no-warnings", "-e", script], { encoding: "utf8", timeout: 90_000 })
    expect(child.status, child.stderr).toBe(0)

    const running = readdirSync("/proc")
      .map(Number)
      .filter((pid) => {
        try {
          return pid > 1 && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(home) && alive(pid)
        } catch {
          return false
        }
      })
    leftovers.push(...running)
    expect(running, "QEMU / virtiofsd processes still running after shutdown").toEqual([])
  })
})
