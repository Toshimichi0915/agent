import { expect, test } from "vitest"

import { destroyCheckVm } from "../src/daemon/engine/checkvm.ts"
import { addCheck, fakeCheckVms, linked, run } from "./check-helpers.ts"
import { envCredential, world } from "./helpers.ts"
import { until } from "./web-helpers.ts"

test("a check whose sandbox is stopped for being over quota while its credentials are delivered is skipped for quota, not a check error", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const boot = ctx.bootVm
  let pushing = false
  ctx.bootVm = async (spec) => {
    const vm = await boot(spec)
    const call = vm.exec.call.bind(vm.exec)
    vm.exec.call = (async (method: string, params: unknown, signal?: AbortSignal) => {
      if (method === "check_secrets") {
        pushing = true
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      return call(method as never, params as never, signal)
    }) as typeof vm.exec.call
    return vm
  }
  const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api"))
  const pending = run(ctx, addCheck(ctx, aliceWs, { check_command: "true", check_credential_ids: JSON.stringify([token]) }))
  await until(() => pushing, "the credentials to be on their way")
  destroyCheckVm(ctx, aliceWs, "quota_exceeded")
  expect(await pending).toMatchObject({ outcome: "skipped_quota" })
})
