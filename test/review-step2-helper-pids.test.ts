import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test, vi } from "vitest"

import { IMAGE_FILES } from "../src/daemon/vm/image.ts"
import { reapOrphans } from "../src/daemon/vm/vm.ts"
import { reviewContext } from "./review-step2-helpers.ts"

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const hasDiskTools = ["truncate", "mke2fs"].every((tool) => !spawnSync(tool, ["--version"], { stdio: "ignore" }).error)

test.skipIf(!hasDiskTools)(
  "virtiofsd's pid is on record while the VM is still starting, so a daemon that crashed during boot leaves nothing running",
  async () => {
    const ctx = reviewContext()
    const { home, vmRun } = ctx.paths
    ctx.config.vm.image_dir = join(home, "image")
    ctx.config.vm.scratch_mb = 8
    ctx.config.workspaces.min_free_disk_mb = 0
    mkdirSync(join(home, "image"))
    for (const file of IMAGE_FILES) writeFileSync(join(home, "image", file), "")
    mkdirSync(join(home, "bin"))
    writeFileSync(join(home, "bin", "virtiofsd"), `#!${process.execPath}\nsetInterval(() => {}, 1000)\n`, { mode: 0o755 })
    vi.stubEnv("PATH", `${join(home, "bin")}:${process.env.PATH}`)
    vi.spyOn(console, "error").mockImplementation(() => {})

    const booting = ctx.bootVm({ kind: "inspect", share: home }).catch((error: unknown) => error)
    const [id] = readdirSync(vmRun)
    const pid = Number(readFileSync(join(vmRun, id!, "pids"), "utf8"))
    await vi.waitFor(() => expect(readFileSync(`/proc/${pid}/cmdline`, "utf8")).toContain(`${id}/fs.sock`))

    expect(reapOrphans(ctx.paths)).toBe(1)
    expect(await booting).toMatchObject({ status: 503, code: "vm_boot_failed" })
    expect(existsSync(`/proc/${pid}`)).toBe(false)
    expect(readdirSync(vmRun)).toEqual([])
  },
)
