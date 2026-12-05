import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

test("Grep finds a match in the middle of a long single-line file (a 3 MB minified bundle), or says the result is truncated", async () => {
  const root = tempDir("grep-longline-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  mkdirSync(workspace)
  mkdirSync(uploads)
  writeFileSync(join(workspace, "bundle.min.js"), "x".repeat(1_500_000) + "API_KEY_NEEDLE" + "x".repeat(1_500_000) + "\n")

  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  const signal = new AbortController().signal
  for (const path of ["bundle.min.js", "."]) {
    const result = await tools.grep({ pattern: "API_KEY_NEEDLE", path }, signal)
    expect(result.matches.length > 0 || result.truncated, `Grep ${path}`).toBe(true)
  }
})
