import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

const MARKER = "25.0417"
afterEach(() => void spawnSync("pkill", ["-x", "-f", `sleep ${MARKER}`]))

test("Bash returns at its timeout even when a background process in its own session keeps the output pipe open", { timeout: 40_000 }, async () => {
  const root = tempDir("bash-escape-")
  for (const dir of ["workspace", "uploads"]) mkdirSync(join(root, dir))
  const tools = createTools({
    workspace: join(root, "workspace"),
    uploads: join(root, "uploads"),
    forbidden: [],
    retryStale: false,
    env: { PATH: process.env.PATH },
  })

  const started = Date.now()
  const result = await tools.bash({ command: `setsid sleep ${MARKER} & echo started`, timeoutMs: 1000 }, new AbortController().signal)

  expect(result.output).toContain("started")
  expect(Date.now() - started).toBeLessThan(10_000)
})
