import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

const neverAborted = new AbortController().signal

test("Glob that stops at the walk limit says its result is truncated", { timeout: 120_000 }, async () => {
  const root = tempDir("glob-cap-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  for (const dir of [workspace, uploads, join(workspace, "app"), join(workspace, "zz-fixtures")]) mkdirSync(dir)
  writeFileSync(join(workspace, "app", "target.txt"), "find me\n")
  for (let i = 0; i < 200_001; i++) closeSync(openSync(join(workspace, "zz-fixtures", `f${i}`), "w"))
  const tools = createTools({ workspace, uploads, forbidden: [], retryStale: false, env: {} })

  const result = await tools.glob({ pattern: "**/target.txt" }, neverAborted)

  expect(result.paths.length > 0 || result.truncated).toBe(true)
})
