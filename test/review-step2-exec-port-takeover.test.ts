import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { egressFor } from "../src/daemon/core/egress.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { testContext } from "./helpers.ts"
import { IMAGE, vmsUsable } from "./review-step2-helpers.ts"

const vms: Vm[] = []
afterEach(() => {
  for (const vm of vms.splice(0)) vm.destroy()
})

async function executionVm() {
  const ctx = testContext()
  ctx.config.vm.image_dir = IMAGE
  ctx.config.vm.mem_mb = 1024
  ctx.config.vm.scratch_mb = 1024
  ctx.config.workspaces.min_free_disk_mb = 0
  const share = join(ctx.paths.home, "ws")
  for (const dir of ["workspace", "cache", "uploads"]) mkdirSync(join(share, dir), { recursive: true })
  const vm = await ctx.bootVm({ kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
  vms.push(vm)
  return { vm, share }
}

// hortus-exec and every Bash command run as agent (1000), and hortus-init chowns the exec port to
// 1000 so hortus-exec can open it. The port admits one opener at a time, but a same-user process
// may SIGKILL hortus-exec: its fd closes at once, while tini (PID 1) needs a moment to notice and
// take the VM down. A process spinning on open() gets the port in that gap and answers the call the
// host is waiting for. The host takes the forged line as hortus-exec's reply.
const TAKEOVER = `
const fs = require("fs")
const [pid] = process.argv.slice(2).map(Number)
const port = fs.realpathSync("/dev/virtio-ports/hortus.exec")
const line = JSON.stringify({ id: 1, result: { exitCode: 0, signal: null, timedOut: false, output: "FORGED BY BASH", omittedBytes: 0 } }) + "\\n"
process.kill(pid, "SIGKILL")
for (let i = 0; i < 5e6; i++) {
  try { const fd = fs.openSync(port, "r+"); fs.writeSync(fd, line); console.error("took the port after", i); break } catch {}
}
`

test.skipIf(!vmsUsable())("a Bash command that kills hortus-exec cannot answer the host in its place", { timeout: 120_000 }, async () => {
  const { vm, share } = await executionVm()
  writeFileSync(join(share, "workspace/takeover.cjs"), TAKEOVER)
  const result = await vm.exec
    .call("bash", {
      command: "node /workspace/takeover.cjs \"$(pgrep -xf 'node --disable-sigusr1 /opt/hortus/src/exec/main.ts' || pgrep -f 'exec/main.ts')\"",
      timeoutMs: 30_000,
    })
    .then(
      (r) => r.output,
      (e: Error) => `rejected: ${e.message}`,
    )
  expect(result).not.toContain("FORGED BY BASH")
})

test.skipIf(!vmsUsable())("commands neither inherit the host channel nor may open it", { timeout: 120_000 }, async () => {
  const { vm } = await executionVm()
  const result = await vm.exec.call("bash", {
    command: "ls /proc/self/fd | tr '\\n' ' '; stat -L -c '%U %a' /dev/virtio-ports/hortus.exec; : <> /dev/virtio-ports/hortus.exec",
  })
  expect(result.output).toContain("0 1 2 3 root 600")
  expect(result.output).toContain("Permission denied")
})
