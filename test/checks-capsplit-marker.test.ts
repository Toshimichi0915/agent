import { expect, test } from "vitest"

import { capText, TOOL_RESULT_CAP } from "../src/shared/exec.ts"

test("a tool result that fits is shown whole even when it contains text that looks like a truncation note", () => {
  const text = `${"a".repeat(TOOL_RESULT_CAP / 2 + 1000)}\n...[truncated 12 bytes]...\n${"b".repeat(100)}`
  expect(Buffer.byteLength(text)).toBeLessThan(TOOL_RESULT_CAP)

  expect(capText(text)).toBe(text)
})
