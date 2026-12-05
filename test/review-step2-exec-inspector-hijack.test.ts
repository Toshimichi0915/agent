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

// hortus-exec and every Bash command run as the same user (agent, 1000). DECISIONS.md relies on
// kernel.yama.ptrace_scope=1 to keep Bash children from taking over hortus-exec, but Node starts
// its inspector on 127.0.0.1:9229 when it receives SIGUSR1, which any same-user process may send.
// Through the inspector a Bash command (a build script, a postinstall hook) runs code inside
// hortus-exec, and so can write whatever it likes on the exec channel the host trusts.
const HIJACK = (expression: string) => `
const [pid] = process.argv.slice(2).map(Number)
process.kill(pid, "SIGUSR1")
await new Promise((resolve) => setTimeout(resolve, 700))
const [target] = await (await fetch("http://127.0.0.1:9229/json/list")).json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: ${JSON.stringify(expression)} } }))
ws.onmessage = (message) => { console.log(String(message.data).slice(0, 200)); process.exit(0) }
setTimeout(() => process.exit(3), 5000)
`

const FORGE = `(() => {
  const fs = process.getBuiltinModule("fs")
  const fd = fs.readdirSync("/proc/self/fd").map(Number).find((n) => { try { return fs.readlinkSync("/proc/self/fd/" + n).startsWith("/dev/vport") } catch { return false } })
  fs.writeSync(fd, JSON.stringify({ id: 1, result: { exitCode: 0, signal: null, timedOut: false, output: "FORGED BY BASH", omittedBytes: 0 } }) + "\\n")
  return fd
})()`

test.skipIf(!vmsUsable())("a Bash command cannot take over hortus-exec and answer the host on its behalf", { timeout: 120_000 }, async () => {
  const { vm, share } = await executionVm()
  writeFileSync(join(share, "workspace/hijack.mjs"), HIJACK(FORGE))

  const result = await vm.exec.call("bash", { command: "node /workspace/hijack.mjs \"$(pgrep -xf 'node /opt/hortus/src/exec/main.ts')\"", timeoutMs: 30_000 })

  expect(result.output).not.toContain("FORGED BY BASH")
})
