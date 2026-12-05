import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { enforceDisk } from "../src/daemon/core/disk.ts"
import { measure } from "../src/daemon/fs-safe.ts"
import { addSession, sessionOf, world } from "./helpers.ts"
import { tempDir } from "./review-step2-helpers.ts"

const locked: string[] = []
afterEach(() => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o755)
})

test("the usage walker survives a guest removing read permission from a directory it is inside of", () => {
  const root = tempDir("measure-")
  mkdirSync(join(root, "a/b"), { recursive: true })
  writeFileSync(join(root, "a/b/f"), Buffer.alloc(64 * 1024, 1))
  const total = { bytes: 0 }
  const steps = measure(root, total)
  for (let i = 0; i < 3; i++) steps.next()
  chmodSync(join(root, "a"), 0o000)
  locked.push(join(root, "a"))
  expect(() => {
    while (!steps.next().done);
  }).not.toThrow()
})

test("one guest toggling a directory's mode does not switch off quota enforcement for other workspaces", async () => {
  const w = world()
  const hostile = getWorkspace(w.ctx, w.aliceWs)!
  const victim = getWorkspace(w.ctx, w.teamWs)!
  const inner = join(hostile.fs_path, "workspace/a/b")
  mkdirSync(inner, { recursive: true })
  for (let i = 0; i < 30_000; i++) writeFileSync(join(inner, `f${i}`), "")
  writeFileSync(join(victim.fs_path, "workspace/big.bin"), Buffer.alloc(2 * 1024 * 1024, 1))
  w.ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", victim.id)

  const hostileSession = addSession(w.ctx, hostile.id, { actor: w.alice, mode: "execution", status: "running" })
  const victimSession = addSession(w.ctx, victim.id, { actor: w.bob, mode: "execution", status: "running" })
  w.ctx.runtime.sessionVms.set(hostileSession, { destroy: () => {} })
  w.ctx.runtime.sessionVms.set(victimSession, { destroy: () => {} })

  const toggle = setTimeout(() => {
    chmodSync(join(hostile.fs_path, "workspace/a"), 0o000)
    locked.push(join(hostile.fs_path, "workspace/a"))
  }, 5)
  const failure = await enforceDisk(w.ctx).then(
    () => null,
    (error: Error) => error.message,
  )
  clearTimeout(toggle)
  expect(failure).toBeNull()
  expect(sessionOf(w.ctx, victimSession)).toMatchObject({ status: "failed", error: "quota_exceeded" })
}, 30_000)
