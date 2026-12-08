import { expect, test } from "vitest"

import { GuestUnresponsive, type ExecChannel } from "../src/daemon/vm/channel.ts"
import { addCheck, fakeCheckVms, run } from "./check-helpers.ts"
import { world } from "./helpers.ts"
import { until } from "./web-helpers.ts"

test("when one check can't be stopped and the sandbox is destroyed, the other checks in it are skipped rather than failed", async () => {
  const { ctx, aliceWs } = world()
  fakeCheckVms(ctx)
  const boot = ctx.bootVm
  ctx.bootVm = async (spec) => {
    const vm = await boot(spec)
    const channel = vm.exec as ExecChannel
    const call = channel.call.bind(channel)
    channel.call = ((method: string, params: { command?: string }, signal?: AbortSignal) => {
      if (method !== "run_check" || params.command !== "sleep 31") return call(method as never, params as never, signal)
      const running = call(method as never, params as never)
      return new Promise((resolve, reject) => {
        void running.then(resolve, reject)
        signal?.addEventListener("abort", () => {
          reject(new GuestUnresponsive())
          channel.close(new GuestUnresponsive())
        })
      })
    }) as typeof channel.call
    return vm
  }
  const sibling = run(ctx, addCheck(ctx, aliceWs, { check_command: "sleep 30" }))
  await until(() => (ctx.runtime.checkVms.get(aliceWs)?.running.size ?? 0) === 1, "the sibling to start")
  const abort = new AbortController()
  const stuck = run(ctx, addCheck(ctx, aliceWs, { check_command: "sleep 31" }), { signal: abort.signal })
  await until(() => (ctx.runtime.checkVms.get(aliceWs)?.running.size ?? 0) === 2, "the second check to start")
  abort.abort()
  expect(await stuck).toMatchObject({ outcome: "check_error" })
  expect(await sibling).toMatchObject({ outcome: "skipped_vm_busy" })
})
