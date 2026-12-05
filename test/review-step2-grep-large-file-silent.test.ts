import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

test("Grep on a text file over 4 MB does not answer like a clean 'no match'", async () => {
  const root = tempDir("grep-large-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  mkdirSync(workspace)
  mkdirSync(uploads)
  writeFileSync(join(workspace, "big.log"), "NEEDLE at the top\n" + "filler line of an ordinary log file\n".repeat(150_000))

  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  const signal = new AbortController().signal
  for (const path of ["big.log", "."]) {
    const result = await tools.grep({ pattern: "NEEDLE", path }, signal)
    expect(result.matches.length > 0 || result.truncated, `Grep ${path}`).toBe(true)
  }
})
