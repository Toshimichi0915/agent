import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

function setup() {
  const root = tempDir("edit-enc-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  mkdirSync(workspace)
  mkdirSync(uploads)
  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  return { workspace, tools }
}

test("Edit on a Latin-1 file changes only the replaced text, or refuses; it never rewrites the file's other bytes", () => {
  const { workspace, tools } = setup()
  const original = Buffer.from("// caf\xe9 au lait\nconst x = 1\n", "latin1")
  writeFileSync(join(workspace, "legacy.js"), original)
  let refused = false
  try {
    tools.edit({ path: "legacy.js", oldText: "const x = 1", newText: "const x = 2" }, new AbortController().signal)
  } catch {
    refused = true
  }
  const after = readFileSync(join(workspace, "legacy.js"))
  if (refused) expect(after.equals(original)).toBe(true)
  else expect(after.equals(Buffer.from("// caf\xe9 au lait\nconst x = 2\n", "latin1"))).toBe(true)
})

test("Edit on a binary file (which Read refuses) does not corrupt its other bytes", () => {
  const { workspace, tools } = setup()
  const original = Buffer.concat([Buffer.from("VERSION=1\n"), Buffer.from([0, 0xff, 0xfe, 0x80, 0x81, 0])])
  writeFileSync(join(workspace, "blob.bin"), original)
  let refused = false
  try {
    tools.edit({ path: "blob.bin", oldText: "VERSION=1", newText: "VERSION=2" }, new AbortController().signal)
  } catch {
    refused = true
  }
  const after = readFileSync(join(workspace, "blob.bin"))
  if (refused) expect(after.equals(original)).toBe(true)
  else expect(after.subarray(10).equals(original.subarray(10))).toBe(true)
})
