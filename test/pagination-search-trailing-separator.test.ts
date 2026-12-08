import { expect, test } from "vitest"

import { searchPage } from "../src/daemon/engine/web.ts"

test("searchPage does not leave a dangling hunk separator when the 20 KB cap is hit between hunks", async () => {
  const pad = (label: string) => label.padEnd(195, ".")
  const lines: string[] = []
  for (let h = 0; h < 25; h++) {
    lines.push(pad(`before1-${h}`))
    lines.push(pad(`before2-${h}`))
    lines.push(pad(`MATCH-${h}`))
    lines.push(pad(`after1-${h}`))
    lines.push(pad(`after2-${h}`))
    lines.push(pad(`gap-${h}`))
  }

  const found = await searchPage(lines.join("\n"), "MATCH-", new AbortController().signal)
  expect(found.truncated).toBe(true)
  expect(found.content.endsWith("\n--")).toBe(false)
  expect(found.content.split("\n").at(-1)).not.toBe("--")
})
