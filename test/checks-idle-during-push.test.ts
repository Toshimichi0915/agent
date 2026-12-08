import { expect, test } from "vitest"

import { addCheck, fakeCheckVms, linked, run } from "./check-helpers.ts"
import { envCredential, world } from "./helpers.ts"

test("a check whose credentials are being delivered keeps the sandbox from stopping for being idle", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const boot = ctx.bootVm
  ctx.bootVm = async (spec) => {
    const vm = await boot(spec)
    const call = vm.exec.call.bind(vm.exec)
    vm.exec.call = (async (method: string, params: unknown, signal?: AbortSignal) => {
      if (method === "check_secrets") await new Promise((resolve) => setTimeout(resolve, 400))
      return call(method as never, params as never, signal)
    }) as typeof vm.exec.call
    return vm
  }
  ctx.config.vm.check_idle_timeout_min = 200 / 60_000
  expect(await run(ctx, addCheck(ctx, aliceWs))).toMatchObject({ outcome: "ok" })

  const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api"))
  const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: "true", check_credential_ids: JSON.stringify([token]) }))
  expect(result.outcome).toBe("ok")
  expect(booted.length).toBe(1)
})
