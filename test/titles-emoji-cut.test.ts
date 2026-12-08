import { expect, test } from "vitest"

import { cleanTitle } from "../src/daemon/core/titles.ts"

test("a title cut to the length limit never ends in half of an emoji", () => {
  const title = cleanTitle(`a${"🚀".repeat(60)}`)
  expect(title).not.toMatch(/[\uD800-\uDBFF]$/)
})
