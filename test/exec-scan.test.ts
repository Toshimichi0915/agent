import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { createScans } from "../src/exec/scan.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scans(timeoutMs?: number) {
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true })
  const root = mkdtempSync(join(process.cwd(), ".tmp", "scan-"))
  roots.push(root)
  for (const dir of ["workspace", "uploads"]) mkdirSync(join(root, dir))
  writeFileSync(join(root, "workspace", "a.txt"), `needle\n${"a".repeat(64)}!\n`)
  const workspace = join(root, "workspace")
  return { workspace, ...createScans({ workspace, uploads: join(root, "uploads"), forbidden: [], retryStale: false }, timeoutMs) }
}

const never = () => new AbortController().signal

test("Grep and Glob answer from a worker", async () => {
  const { grep, glob, workspace } = scans()
  expect((await grep({ pattern: "needle" }, never())).matches).toEqual([{ path: join(workspace, "a.txt"), line: 1, text: "needle", at: 0 }])
  expect((await glob({ pattern: "*.txt" }, never())).paths).toEqual([join(workspace, "a.txt")])
  await expect(grep({ pattern: "(" }, never())).rejects.toThrow(/Invalid regular expression/)
})

test("a pattern that never finishes is stopped by cancelling or by the time limit", async () => {
  const cancelled = scans()
  await expect(cancelled.grep({ pattern: "^(a+)+$" }, AbortSignal.timeout(300))).rejects.toThrow("Cancelled.")
  const limited = scans(300)
  await expect(limited.glob({ pattern: "{a,b}".repeat(24) }, never())).rejects.toThrow(/took too long|too much memory/)
})
