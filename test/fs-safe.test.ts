import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"

import { emptyTree, now, removeTree } from "../src/daemon/fs-safe.ts"

const scratch = () => mkdtempSync(join(tmpdir(), "hortus-fs-"))

test("removes read-only and inaccessible directories", () => {
  const root = join(scratch(), "tree")
  mkdirSync(join(root, "gomod/pkg"), { recursive: true })
  writeFileSync(join(root, "gomod/pkg/file.go"), "x")
  mkdirSync(join(root, "locked/inner"), { recursive: true })
  writeFileSync(join(root, "locked/inner/file"), "x")
  chmodSync(join(root, "gomod/pkg"), 0o555)
  chmodSync(join(root, "gomod"), 0o555)
  chmodSync(join(root, "locked/inner"), 0o000)
  chmodSync(join(root, "locked"), 0o000)
  now(removeTree(root))
  expect(existsSync(root)).toBe(false)
})

test("unlinks symlinks without following them", () => {
  const base = scratch()
  const outside = join(base, "outside")
  mkdirSync(outside)
  writeFileSync(join(outside, "keep.txt"), "keep")
  const root = join(base, "tree")
  mkdirSync(join(root, "sub"), { recursive: true })
  symlinkSync(outside, join(root, "sub/dir-link"))
  symlinkSync(join(outside, "keep.txt"), join(root, "file-link"))
  now(emptyTree(root))
  expect(existsSync(root)).toBe(true)
  expect(existsSync(join(root, "sub"))).toBe(false)
  expect(existsSync(join(outside, "keep.txt"))).toBe(true)
})

test("removing a missing tree is a no-op", () => {
  now(removeTree(join(scratch(), "missing")))
})
