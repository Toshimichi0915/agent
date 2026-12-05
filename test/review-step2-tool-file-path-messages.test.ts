import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

function setup() {
  const root = tempDir("tool-msg-")
  const workspace = join(root, "workspace")
  const uploads = join(root, "uploads")
  mkdirSync(workspace)
  mkdirSync(uploads)
  writeFileSync(join(workspace, "notes.txt"), "hello\n")
  const tools = createTools({ workspace, uploads, forbidden: [join(root, "secrets")], retryStale: false, env: { PATH: process.env.PATH, HOME: root } })
  return { workspace, tools }
}

test("LS on a file explains that it is a file instead of leaking an internal /proc/self/fd errno message", () => {
  const { tools } = setup()
  let message = ""
  try {
    tools.ls({ path: "notes.txt" }, new AbortController().signal)
  } catch (error) {
    message = (error as Error).message
  }
  expect(message).not.toMatch(/proc\/self\/fd|ENOTDIR|scandir/)
  expect(message).toMatch(/notes\.txt/)
})

test("Glob given a file as its folder does not answer like a clean 'no match'", async () => {
  const { tools } = setup()
  let outcome: string
  try {
    const result = await tools.glob({ pattern: "*", path: "notes.txt" }, new AbortController().signal)
    outcome = result.paths.length || result.truncated ? "answered" : "silent-empty"
  } catch {
    outcome = "error"
  }
  expect(outcome).not.toBe("silent-empty")
})

test("a failed Edit of a missing file leaves no new folders behind", () => {
  const { workspace, tools } = setup()
  expect(() => tools.edit({ path: "never/created/file.txt", oldText: "a", newText: "b" }, new AbortController().signal)).toThrow(/does not exist/)
  expect(existsSync(join(workspace, "never"))).toBe(false)
})
