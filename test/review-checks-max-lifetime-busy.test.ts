import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { addCheck, fakeCheckVms, run } from "./check-helpers.ts"
import { world } from "./helpers.ts"
import { until } from "./web-helpers.ts"

test("a check sandbox past its maximum lifetime takes no new checks even while another check is running in it", async () => {
  const { ctx, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const marker = join(ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", aliceWs)!.fs_path, "workspace", "go")
  const long = run(ctx, addCheck(ctx, aliceWs, { check_command: "while [ ! -e go ]; do sleep 0.05; done" }))
  await until(() => (ctx.runtime.checkVms.get(aliceWs)?.running.size ?? 0) === 1, "the long check to start")
  ctx.runtime.checkVms.get(aliceWs)!.bootedAt = Date.now() - (ctx.config.vm.check_max_lifetime_hours * 3_600_000 + 1000)

  const next = run(ctx, addCheck(ctx, aliceWs, { check_command: "true" }), { manual: true })
  await sleep(300)
  writeFileSync(marker, "")
  await long
  expect(await next).toMatchObject({ outcome: "ok" })
  expect(booted.length).toBe(2)
})
