import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { admitWorkspaceVm, enforceDisk, measureTree } from "../src/daemon/core/disk.ts"
import type { DiskUsage } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { addSession, notificationsOf, sessionOf, world } from "./helpers.ts"

const KB = 1024

function fill(dir: string, name: string, bytes: number) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), Buffer.alloc(bytes, 1))
}

test("usage is reported per bucket and skips unreadable subtrees", async () => {
  const w = world()
  const root = getWorkspace(w.ctx, w.teamWs)!.fs_path
  fill(join(root, "workspace/src"), "a.bin", 256 * KB)
  fill(join(root, "cache/npm"), "b.bin", 128 * KB)
  fill(join(root, "uploads"), "c.bin", 64 * KB)
  fill(join(root, "workspace/locked"), "hidden.bin", 512 * KB)
  chmodSync(join(root, "workspace/locked"), 0o000)

  const usage = await client(w.ctx, w.bob).json<DiskUsage>("GET", `/api/workspaces/${w.teamWs}/usage`)
  chmodSync(join(root, "workspace/locked"), 0o700)
  expect(usage.quotaBytes).toBe(getWorkspace(w.ctx, w.teamWs)!.quota_mb * KB * KB)
  expect(usage.workspace).toBeGreaterThanOrEqual(256 * KB)
  expect(usage.workspace).toBeLessThan(400 * KB)
  expect(usage.cache).toBeGreaterThanOrEqual(128 * KB)
  expect(usage.uploads).toBeGreaterThanOrEqual(64 * KB)
  expect(await measureTree(join(root, "missing"))).toBe(0)
})

test("a workspace over quota can't start Plan/Execution VMs", async () => {
  const w = world()
  const ws = getWorkspace(w.ctx, w.teamWs)!
  await admitWorkspaceVm(w.ctx, ws)
  fill(join(ws.fs_path, "cache/npm"), "big.bin", 1100 * KB)
  w.ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", ws.id)
  await expect(admitWorkspaceVm(w.ctx, getWorkspace(w.ctx, ws.id)!)).rejects.toMatchObject({ status: 507, code: "quota_exceeded" })
})

test("low host disk refuses every VM kind before quota is even considered", async () => {
  const w = world()
  w.ctx.config.workspaces.min_free_disk_mb = Number.MAX_SAFE_INTEGER
  await expect(admitWorkspaceVm(w.ctx, getWorkspace(w.ctx, w.teamWs)!)).rejects.toMatchObject({ status: 507, code: "host_disk_low" })
  await expect(w.ctx.bootVm({ kind: "inspect", share: "/nonexistent" })).rejects.toMatchObject({ status: expect.any(Number) })
})

test("the monitor fails sessions with live VMs when the workspace goes over quota", async () => {
  const w = world()
  const ws = getWorkspace(w.ctx, w.teamWs)!
  const destroyed: string[] = []
  const live = addSession(w.ctx, w.teamWs, { actor: w.bob, mode: "execution", status: "running" })
  const cold = addSession(w.ctx, w.teamWs, { actor: w.bob, mode: "plan", status: "waiting" })
  const other = addSession(w.ctx, w.aliceWs, { actor: w.alice, mode: "execution", status: "running" })
  w.ctx.runtime.sessionVms.set(live, { destroy: () => destroyed.push("live") })
  w.ctx.runtime.sessionVms.set(other, { destroy: () => destroyed.push("other") })

  await enforceDisk(w.ctx)
  expect(sessionOf(w.ctx, live).status).toBe("running")

  fill(join(ws.fs_path, "workspace"), "big.bin", 1100 * KB)
  w.ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", ws.id)
  await enforceDisk(w.ctx)
  expect(sessionOf(w.ctx, live)).toMatchObject({ status: "failed", error: "quota_exceeded" })
  expect(sessionOf(w.ctx, cold).status).toBe("waiting")
  expect(sessionOf(w.ctx, other).status).toBe("running")
  expect(destroyed).toEqual(["live"])
  expect(notificationsOf(w.ctx, w.bob.id).map((n) => n.event_type)).toContain("quota_exceeded")
})

test("the monitor fails every live session when the host runs low on disk", async () => {
  const w = world()
  const live = addSession(w.ctx, w.teamWs, { actor: w.bob, mode: "plan", status: "running" })
  w.ctx.runtime.sessionVms.set(live, { destroy: () => {} })
  w.ctx.config.workspaces.min_free_disk_mb = Number.MAX_SAFE_INTEGER
  await enforceDisk(w.ctx)
  expect(sessionOf(w.ctx, live)).toMatchObject({ status: "failed", error: "host_disk_low" })
  expect(notificationsOf(w.ctx, w.bob.id).map((n) => n.event_type)).toContain("session_failed")
})
