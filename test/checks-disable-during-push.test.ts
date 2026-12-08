import { existsSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { addCheck, fakeCheckVms, linked, run } from "./check-helpers.ts"
import { envCredential, world } from "./helpers.ts"
import { until } from "./web-helpers.ts"

test("a schedule switched off while its credentials are being delivered leaves no secrets in a warm check sandbox", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const boot = ctx.bootVm
  let pushing = false
  let release = () => {}
  ctx.bootVm = async (spec) => {
    const vm = await boot(spec)
    const call = vm.exec.call.bind(vm.exec)
    vm.exec.call = (async (method: string, params: unknown, signal?: AbortSignal) => {
      if (method === "check_secrets") {
        pushing = true
        await new Promise<void>((resolve) => (release = resolve))
      }
      return call(method as never, params as never, signal)
    }) as typeof vm.exec.call
    return vm
  }
  const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api"))
  const schedule = addCheck(ctx, aliceWs, { check_command: "true", check_credential_ids: JSON.stringify([token]) })
  const abort = new AbortController()
  const pending = run(ctx, schedule, { signal: abort.signal })
  await until(() => pushing, "the credentials to be on their way")

  ctx.db.tx(() => ctx.db.run("UPDATE schedules SET enabled = 0, revision = revision + 1 WHERE id = ?", schedule.id))
  abort.abort()
  await sleep(50)
  release()
  await pending

  const handle = ctx.runtime.checkVms.get(aliceWs)
  const secrets = join(booted[0]!.secretsDir, "check", schedule.id)
  expect(handle?.state === "running" && existsSync(secrets)).toBe(false)
})
