import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

function setup() {
  const root = tempDir("grep-trunc-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  mkdirSync(join(workspace, "src"), { recursive: true })
  mkdirSync(join(workspace, "dist"))
  mkdirSync(uploads)
  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  return { workspace, tools }
}

const signal = new AbortController().signal

test("a 3 MB one-line source map elsewhere in the tree does not make every Grep report 'more matches not shown'", async () => {
  const { workspace, tools } = setup()
  writeFileSync(join(workspace, "src", "app.ts"), "export const handler = () => 1\n")
  writeFileSync(join(workspace, "dist", "app.js.map"), `{"version":3,"mappings":"${"AAAA,".repeat(600_000)}"}\n`)

  const result = await tools.grep({ pattern: "handler" }, signal)

  expect(result.matches.map((m) => m.path)).toEqual([join(workspace, "src", "app.ts")])
  expect(result.truncated).toBe(false)
})

test("a long minified line that matches is reported once, not once per internal 1 MB piece", async () => {
  const { workspace, tools } = setup()
  writeFileSync(join(workspace, "dist", "bundle.min.js"), `${"var a=1;".repeat(700_000)}\n`)

  const result = await tools.grep({ pattern: "var a=1;" }, signal)

  expect(result.matches.map((m) => m.line)).toEqual([1])
})

test("Grep's text for a match deep inside a long line shows the matched text", async () => {
  const { workspace, tools } = setup()
  writeFileSync(join(workspace, "dist", "bundle.min.js"), `${"a=1;".repeat(50_000)}function needleHandler(){}${"b=2;".repeat(50_000)}\n`)

  const result = await tools.grep({ pattern: "needleHandler" }, signal)

  expect(result.matches).toHaveLength(1)
  expect(result.matches[0]!.text).toContain("needleHandler")
})
