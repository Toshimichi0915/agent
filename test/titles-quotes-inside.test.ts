import { expect, test } from "vitest"

import { cleanTitle } from "../src/daemon/core/titles.ts"

test("quotes that do not wrap the whole title are left as the model wrote them", () => {
  expect(cleanTitle('"main" vs "release" branches')).toBe('"main" vs "release" branches')
  expect(cleanTitle('"main" vs "release"')).toBe('"main" vs "release"')
  expect(cleanTitle("'a' or 'b'")).toBe("'a' or 'b'")
})
