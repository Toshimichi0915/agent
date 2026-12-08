import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterEach, expect, test } from "vitest"

import { createWorkspace, deleteWorkspace } from "../src/daemon/core/workspaces.ts"
import { addUser, testContext } from "./helpers.ts"

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("deleting a workspace removes its folder when the workspaces root is a symlink to another disk", async () => {
  mkdirSync(resolve(".tmp"), { recursive: true })
  const base = mkdtempSync(resolve(".tmp", "symroot-"))
  scratch.push(base)
  const real = join(base, "disk")
  mkdirSync(real)
  const link = join(base, "workspaces")
  symlinkSync(real, link)
  const ctx = testContext()
  ctx.config.workspaces.root_dir = link
  const alice = addUser(ctx, "alice")
  const id = createWorkspace(ctx, alice, { name: "mine", ownerKind: "user", ownerId: alice.id })
  await deleteWorkspace(ctx, alice, id)
  expect(readdirSync(real).filter((name) => name !== ".shell_homes")).toEqual([])
  expect(existsSync(join(real, id))).toBe(false)
})
