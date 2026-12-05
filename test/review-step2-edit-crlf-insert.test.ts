import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

function setup() {
  const root = tempDir("edit-crlf-insert-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  mkdirSync(workspace, { recursive: true })
  mkdirSync(uploads)
  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  return { workspace, tools }
}

const signal = new AbortController().signal

test("Edit that adds a line after a single-line oldText in a CRLF file keeps the file's CRLF line endings", async () => {
  const { workspace, tools } = setup()
  writeFileSync(join(workspace, "Program.cs"), "class A {\r\n  int x;\r\n}\r\n")

  const result = await tools.edit({ path: "Program.cs", oldText: "  int x;", newText: "  int x;\n  int y;" }, signal)

  expect(result.replacements).toBe(1)
  expect(readFileSync(join(workspace, "Program.cs"), "utf8")).toBe("class A {\r\n  int x;\r\n  int y;\r\n}\r\n")
})
