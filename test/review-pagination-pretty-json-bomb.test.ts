import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { expect, test } from "vitest"

import { prettyJson } from "../src/shared/exec.ts"

setFlagsFromString("--expose-gc")
const gc = runInNewContext("gc") as () => void

test("prettyJson does not allocate hundreds of megabytes on the main thread for deeply nested compact JSON", () => {
  const unit = "[".repeat(400) + "]".repeat(400)
  const body = "[" + Array(1200).fill(unit).join(",") + "]"
  expect(body.length).toBeLessThan(1024 * 1024)

  gc()
  const before = process.memoryUsage().heapUsed
  const out = prettyJson(body, "application/json")
  const after = process.memoryUsage().heapUsed

  expect(out).toBe(body)
  expect(after - before).toBeLessThan(64 * 1024 * 1024)
})
