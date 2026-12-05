import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

const SWAPPER = `
const { renameSync, symlinkSync, writeFileSync } = require("node:fs")
const [target, secret] = process.argv.slice(1)
const end = Date.now() + 8000
for (let i = 0; Date.now() < end; i++) {
  writeFileSync(target + ".f", "harmless\\n")
  renameSync(target + ".f", target)
  symlinkSync(secret, target + ".l")
  renameSync(target + ".l", target)
}
`

test("Read checks the path it actually opens, so a racing symlink swap can't reach the secrets mount", async () => {
  const root = tempDir("tools-")
  const dirs = { workspace: join(root, "workspace"), uploads: join(root, "uploads"), secrets: join(root, "secrets") }
  for (const dir of Object.values(dirs)) mkdirSync(dir)
  writeFileSync(join(dirs.secrets, "token"), "s3cr3t-value\n")
  const tools = createTools({ workspace: dirs.workspace, uploads: dirs.uploads, forbidden: [dirs.secrets], retryStale: false, env: {} })
  const target = join(dirs.workspace, "x")
  writeFileSync(target, "harmless\n")
  const swapper = spawn(process.execPath, ["-e", SWAPPER, target, join(dirs.secrets, "token")], { stdio: "ignore" })
  let leaked = ""
  try {
    await new Promise((done) => setTimeout(done, 100))
    for (let attempt = 0; attempt < 20_000 && !leaked; attempt++) {
      try {
        const { content } = await tools.read({ path: "x" }, new AbortController().signal)
        if (content.includes("s3cr3t")) leaked = content
      } catch {
        continue
      }
    }
  } finally {
    swapper.kill("SIGKILL")
  }
  expect(leaked).toBe("")
})
