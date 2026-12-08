import { expect, test } from "vitest"

import { egressFor } from "../src/daemon/core/egress.ts"
import { cleanup, serveSite, vmContext, vmsUsable } from "./vm-helpers.ts"

const HOSTILE = `<!doctype html><title>x</title><script>document.title = "A".repeat(40 * 1024 * 1024)</script><p>hello</p>`

test.skipIf(!vmsUsable())("a page with a huge title can't take down the Execution VM through a browser action's answer", { timeout: 120_000 }, async () => {
  const { ctx, share } = vmContext()
  await serveSite(ctx, (_req, res) => res.setHeader("content-type", "text/html").end(HOSTILE))
  const vm = await ctx.bootVm({ kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
  cleanup(() => vm.destroy())

  const navigated = await vm.exec.call("browser", { action: "navigate", url: "http://site.test/" }).then(
    (result) => ({ ok: true, bytes: Buffer.byteLength(result.text) }),
    (error: Error) => ({ ok: false, error: error.message }),
  )
  expect(navigated).toEqual({ ok: true, bytes: expect.any(Number) })
  expect((navigated as { bytes: number }).bytes).toBeLessThanOrEqual(64 * 1024)
  expect((await vm.exec.call("bash", { command: "echo alive" })).output.trim()).toBe("alive")
})
