import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { PROJECT, tempDir } from "./review-step2-helpers.ts"

const SCRIPT = `
import { createTools } from ${JSON.stringify(join(PROJECT, "src/exec/tools.ts"))}
const [workspace, uploads, method] = process.argv.slice(1)
const tools = createTools({ workspace, uploads, forbidden: [], retryStale: false, env: {} })
const signal = new AbortController().signal
try {
  if (method === "edit") await tools.edit({ path: "pipe", oldText: "a", newText: "b" }, signal)
  else await tools.write({ path: "pipe", content: "x" }, signal)
} catch (error) {
  console.log("answered:", error.message)
}
`

for (const method of ["edit", "write"]) {
  test(`${method} on a FIFO in /workspace answers instead of blocking hortus-exec's event loop`, () => {
    const root = tempDir("fifo-")
    const workspace = join(root, "workspace")
    const uploads = join(root, "uploads")
    mkdirSync(workspace)
    mkdirSync(uploads)
    expect(spawnSync("mkfifo", [join(workspace, "pipe")]).status).toBe(0)
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", SCRIPT, workspace, uploads, method], { encoding: "utf8", timeout: 5000 })
    expect(run.signal, `hortus-exec ${method} was still blocked after 5 s`).toBeNull()
    expect(run.stdout).toContain("answered:")
  })
}
