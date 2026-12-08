import { expect, test } from "vitest"

import { egressFor } from "../src/daemon/core/egress.ts"
import { cleanup, serveSite, vmContext, vmsUsable } from "./vm-helpers.ts"

// The guest bounds a reply by its JavaScript string length (16 Mi UTF-16 units, src/exec/server.ts) while the host
// channel bounds a line by bytes (32 MiB, src/daemon/vm/channel.ts). A page that tampers with the functions the
// title script calls can return ~12.6 M three-byte characters: under the guest's bound, ~38 MB on the wire, so the
// host treats it as a protocol error and destroys the Execution VM.
const HOSTILE = `<!doctype html><title>x</title><script>
const big = "中".repeat(12 * 1024 * 1024)
String.prototype.slice = function () { return big }
</script><p>hello</p>`

test.skipIf(!vmsUsable())("a page returning a huge multi-byte title can't take down the Execution VM", { timeout: 180_000 }, async () => {
  const { ctx, share } = vmContext()
  await serveSite(ctx, (_req, res) => res.setHeader("content-type", "text/html; charset=utf-8").end(HOSTILE))
  const vm = await ctx.bootVm({ kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
  cleanup(() => vm.destroy())

  const navigated = await vm.exec.call("browser", { action: "navigate", url: "http://site.test/" }).then(
    (result) => ({ ok: true, bytes: Buffer.byteLength(result.text) }),
    (error: Error) => ({ ok: false, message: error.message.slice(0, 200) }),
  )
  expect(navigated).not.toEqual(expect.objectContaining({ message: expect.stringContaining("could not understand") }))
  expect((await vm.exec.call("bash", { command: "echo alive" })).output.trim()).toBe("alive")
})

test("every reply hortus-exec writes fits the host channel's 32 MiB line limit, whatever the characters", async () => {
  const { serve } = await import("../src/exec/server.ts")
  const lines: string[] = []
  let deliver: (chunk: Buffer) => void = () => {}
  serve(
    { onData: (listener) => (deliver = listener), write: (text) => void lines.push(text) },
    { bash: async () => ({ output: "中".repeat(12 * 1024 * 1024), exitCode: 0, signal: null, timedOut: false, omittedBytes: 0 }) } as never,
    "execution",
  )
  deliver(Buffer.from(`${JSON.stringify({ id: 1, method: "bash", params: { command: "x" } })}\n`))
  await new Promise((resolve) => setTimeout(resolve, 200))
  const reply = lines.find((line) => line.startsWith('{"id":1'))!
  expect(Buffer.byteLength(reply)).toBeLessThanOrEqual(32 * 1024 * 1024)
})
