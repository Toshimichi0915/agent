import { randomBytes } from "node:crypto"
import { expect, test } from "vitest"

import { createScrubber } from "../src/daemon/engine/scrub.ts"

test("trimming the output cut keeps harmless text that only repeats a credential's first letter", () => {
  const scrubber = createScrubber()
  scrubber.add("api", ["0f3a9c7e1b2d4f60"])
  const head = "rows:\n" + "0".repeat(4090)
  const [kept] = scrubber.trimCut(head, "")
  expect(kept.length).toBeGreaterThanOrEqual(head.length - scrubber.longest())
})

test("trimming the output cut stays fast when long credentials share a first letter with the output", () => {
  const scrubber = createScrubber()
  scrubber.add(
    "cookies",
    Array.from({ length: 20 }, () => "e" + randomBytes(1500).toString("base64url")),
  )
  const started = performance.now()
  scrubber.trimCut("e".repeat(4096), "")
  expect(performance.now() - started).toBeLessThan(500)
})
