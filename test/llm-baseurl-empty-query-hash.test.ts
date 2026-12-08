import { expect, test } from "vitest"

import { parseBaseUrl } from "../src/shared/llm.ts"

test("parseBaseUrl rejects bare trailing ? or # that would corrupt appended API paths", () => {
  expect(parseBaseUrl("https://example.com/v1?").ok).toBe(false)
  expect(parseBaseUrl("https://example.com/v1#").ok).toBe(false)
})
