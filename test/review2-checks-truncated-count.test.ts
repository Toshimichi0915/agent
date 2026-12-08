import { expect, test } from "vitest"

import { addCheck, fakeCheckVms, run } from "./check-helpers.ts"
import { world } from "./helpers.ts"

test("long check output says how many bytes were left out in the middle", async () => {
  const { ctx, aliceWs } = world()
  fakeCheckVms(ctx)
  const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: "head -c 100000 /dev/zero | tr '\\0' a" }))
  expect(result.outcome).toBe("ok")
  const omitted = Number(/\[truncated (\d+) bytes\]/.exec(result.output)?.[1])
  expect(omitted).toBeGreaterThan(100000 - 16 * 1024 - 100)
})
