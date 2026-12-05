import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import type { Vm } from "../src/daemon/vm/vm.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("one member re-starting the sign-in browser in a loop cannot have more Login VMs booting at once than vm.max_login", async () => {
  const { ctx, alice } = world()
  const booting: { finish: () => void }[] = []
  let alive = 0
  ctx.bootVm = () =>
    new Promise<Vm>((resolve) => {
      alive++
      const vm = {
        id: `vm_${booting.length}`,
        exited: new Promise<void>(() => {}),
        exec: { call: async () => ({ ok: true }) },
        destroy: () => void alive--,
      } as unknown as Vm
      booting.push({ finish: () => resolve(vm) })
    })

  const api = client(ctx, alice)
  const requests = Array.from({ length: 10 }, () => api("POST", "/api/login-vms", { targetScope: `user:${alice.id}` }))
  await sleep(20)

  const concurrentVms = alive
  for (const boot of booting) boot.finish()
  await Promise.all(requests)

  expect(ctx.runtime.loginVms.size).toBe(1)
  expect(concurrentVms).toBeLessThanOrEqual(ctx.config.vm.max_login)
})
