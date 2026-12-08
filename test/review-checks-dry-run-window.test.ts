import { expect, test } from "vitest"

import { addCheck, fakeCheckVms, linked, run } from "./check-helpers.ts"
import { envCredential, world } from "./helpers.ts"
import { until } from "./web-helpers.ts"

test("once a dry run with a switched-off schedule's credentials ends, no new check joins its sandbox", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const boot = ctx.bootVm
  let forgetting = false
  let release = () => {}
  ctx.bootVm = async (spec) => {
    const vm = await boot(spec)
    const call = vm.exec.call.bind(vm.exec)
    vm.exec.call = (async (method: string, params: unknown, signal?: AbortSignal) => {
      if (method === "check_forget") {
        forgetting = true
        await new Promise<void>((resolve) => (release = resolve))
      }
      return call(method as never, params as never, signal)
    }) as typeof vm.exec.call
    return vm
  }
  const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api"))
  const disabled = addCheck(ctx, aliceWs, { enabled: 0, check_command: "true", check_credential_ids: JSON.stringify([token]) })
  const dryRun = run(ctx, disabled, { manual: true, ephemeral: true })
  await until(() => forgetting, "the dry run to finish its command")

  const later = await run(ctx, addCheck(ctx, aliceWs, { check_command: "true" }))
  release()
  await dryRun
  expect(booted.length === 1 && later.outcome === "ok" && later.confidentiality === "PRIVATE").toBe(false)
})
