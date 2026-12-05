import { expect, test } from "vitest"

import { egressFor } from "../src/daemon/core/egress.ts"
import { cleanup, serveSite, vmContext, vmsUsable } from "./vm-helpers.ts"

const HOSTILE = `<!doctype html><title>x</title><script>
Object.defineProperty(document, "title", { get() { throw new Error("A".repeat(40 * 1024 * 1024)) } })
</script><p>hello</p>`

test.skipIf(!vmsUsable())("a page whose title getter throws a huge error can't take down the Execution VM on navigate", { timeout: 120_000 }, async () => {
  const { ctx, share } = vmContext()
  await serveSite(ctx, (_req, res) => res.setHeader("content-type", "text/html").end(HOSTILE))
  const vm = await ctx.bootVm({ kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
  cleanup(() => vm.destroy())

  const navigated = await vm.exec.call("browser", { action: "navigate", url: "http://site.test/" }).then(
    (result) => ({ ok: true, bytes: Buffer.byteLength(result.text) }),
    (error: Error) => ({ ok: false, bytes: Buffer.byteLength(error.message) }),
  )
  expect(navigated.bytes).toBeLessThanOrEqual(64 * 1024)
  expect((await vm.exec.call("bash", { command: "echo alive" })).output.trim()).toBe("alive")
})
