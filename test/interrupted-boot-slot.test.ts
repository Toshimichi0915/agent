import { expect, test } from "vitest"

import { settled } from "../src/daemon/engine/run.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("a session queued for a VM slot starts once the slot holder is interrupted while its VM boots", async () => {
  const w = engineWorld([say("second session answer")])
  w.ctx.config.vm.max_concurrent = 1
  const boot = w.ctx.bootVm
  let finishBoot: () => void = () => {}
  const gate = new Promise<void>((resolve) => (finishBoot = resolve))
  let first = true
  w.ctx.bootVm = async (spec) => {
    if (first) {
      first = false
      await gate
    }
    return boot(spec) as Promise<Vm>
  }

  const { id: holder } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "first" })
  await expect.poll(() => w.ctx.runtime.sessionVms.has(holder)).toBe(true)
  const { id: queued } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "second" })
  await expect.poll(() => w.ctx.runtime.queueReasons.get(queued)).toBe("waiting for VM slot")

  // The user interrupts the first session while its VM is still booting; the boot then completes.
  await w.api.json("POST", `/api/sessions/${holder}/interrupt`)
  finishBoot()
  await settled(w.ctx)
  await new Promise((resolve) => setTimeout(resolve, 100))
  await settled(w.ctx)

  // The holder is now an idle waiting session with a warm VM that freeSlot() could evict at once,
  // yet nothing re-dispatches the queued session (it waits for the idle sweep, minutes later).
  expect(w.row(holder).status).toBe("waiting")
  expect({ status: w.row(queued).status, reason: w.ctx.runtime.queueReasons.get(queued) }).toEqual({ status: "waiting", reason: undefined })
})
