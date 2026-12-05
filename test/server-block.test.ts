import { rmSync, writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import { recordUsage } from "../src/daemon/core/usage.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("every member is told when the whole server is paused or has reached today's spending limit", async () => {
  const { ctx, bob, teamWs } = world()
  const block = async () => ((await (await client(ctx, bob)("GET", "/api/snapshot")).json()) as Snapshot).serverBlock
  expect(await block()).toBeNull()

  writeFileSync(ctx.paths.paused, "")
  expect(await block()).toBe("paused")
  rmSync(ctx.paths.paused)

  recordUsage(ctx, teamWs, 0, ctx.config.limits.global_daily_usd)
  expect(await block()).toBe("global_daily_usd")
})
