import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { expect, test } from "vitest"

import { measure } from "../src/daemon/fs-safe.ts"
import { tempDir } from "./review-step2-helpers.ts"

setFlagsFromString("--expose-gc")
const gc = runInNewContext("gc") as () => void
const retained = () => {
  gc()
  const { heapUsed, arrayBuffers } = process.memoryUsage()
  return heapUsed + arrayBuffers
}

test("measuring a folder with many empty sub-folders does not hold hundreds of bytes per sub-folder", { timeout: 120_000 }, () => {
  const root = tempDir("wide-")
  const count = 100_000
  for (let i = 0; i < count; i++) mkdirSync(join(root, `d${i}`))

  const before = retained()
  const total = { bytes: 0 }
  const steps = measure(root, total)
  let peak = 0
  for (let step = 1; !steps.next().done; step++) if (step === count + 2 || step % 25_000 === 0) peak = Math.max(peak, retained())

  expect(total.bytes).toBe(count * 4096)
  expect((peak - before) / count).toBeLessThan(64)
})
