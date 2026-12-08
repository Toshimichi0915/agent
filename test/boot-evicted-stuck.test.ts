import { expect, test } from "vitest"

import { markWorkspaceMutated } from "../src/daemon/core/sessions.ts"
import { settled } from "../src/daemon/engine/run.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("a Plan session whose VM boot is cancelled by a workspace mutation still runs once slots are free", async () => {
  const w = engineWorld([say("answer")])
  const boot = w.ctx.bootVm
  let finishBoot: () => void = () => {}
  const gate = new Promise<void>((resolve) => (finishBoot = resolve))
  w.ctx.bootVm = async (spec) => {
    await gate
    return boot(spec) as Promise<Vm>
  }

  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "question" })
  await expect.poll(() => w.ctx.runtime.sessionVms.has(id)).toBe(true)

  // Another session's Execution boot or Execution turn end in the same workspace (mark_workspace_mutated).
  markWorkspaceMutated(w.ctx, w.teamWs)
  // A real boot takes seconds, so it finishes well after the eviction's slotFreed() wake-up ran.
  await new Promise((resolve) => setTimeout(resolve, 20))
  finishBoot()
  await settled(w.ctx)
  await new Promise((resolve) => setTimeout(resolve, 100))
  await settled(w.ctx)

  // Plenty of vm.max_concurrent slots are free, yet the session is parked as "waiting for VM slot" and nothing wakes it.
  expect({ status: w.row(id).status, reason: w.ctx.runtime.queueReasons.get(id) }).toEqual({ status: "waiting", reason: undefined })
})
