import { expect, test } from "vitest"

import { gitInspect } from "../src/daemon/core/inspect.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { world } from "./helpers.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("the Inspect VM idle TTL never destroys a VM while a git_inspect call is in flight", async () => {
  const w = world()
  w.ctx.config.vm.inspect_idle_timeout_s = 1
  let destroyedDuringCall = false
  let inCall = false
  w.ctx.bootVm = async () => {
    await sleep(700)
    let closed: Error | null = null
    return {
      exited: new Promise<void>(() => {}),
      destroy: () => {
        if (inCall) destroyedDuringCall = true
        closed = new Error("The VM was shut down.")
      },
      exec: {
        call: async () => {
          inCall = true
          await sleep(700)
          inCall = false
          if (closed) throw closed
          return { output: "## main", exitCode: 0, truncated: false }
        },
      },
    } as unknown as Vm
  }
  const result = await gitInspect(w.ctx, w.bob, w.teamWs, ".", "status").catch((error: Error) => error)
  expect(destroyedDuringCall).toBe(false)
  expect(result).toEqual({ output: "## main", exitCode: 0, truncated: false })
})
