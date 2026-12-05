import { closeSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { openDir, removeEntry } from "../src/daemon/fs-safe.ts"
import { tempDir } from "./review-step2-helpers.ts"

test("deleting a folder succeeds when the guest removes some of its files while the walk is running", () => {
  const root = tempDir("race-")
  mkdirSync(join(root, "target", "inner"), { recursive: true })
  for (const name of ["a", "b", "c"]) writeFileSync(join(root, "target", name), name)
  writeFileSync(join(root, "target", "inner", "d"), "d")

  const dirFd = openDir(root)
  try {
    const steps = removeEntry(dirFd, "target")
    steps.next()
    rmSync(join(root, "target", "a"))
    rmSync(join(root, "target", "b"))
    rmSync(join(root, "target", "c"))
    rmSync(join(root, "target", "inner"), { recursive: true })
    expect(() => {
      while (!steps.next().done);
    }).not.toThrow()
  } finally {
    closeSync(dirFd)
  }
  expect(existsSync(join(root, "target"))).toBe(false)
})
