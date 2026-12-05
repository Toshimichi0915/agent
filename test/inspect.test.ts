import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { getWorkspace } from "../src/daemon/core/acl.ts"
import { gitInspect } from "../src/daemon/core/inspect.ts"
import { createWorkspace, deleteWorkspace } from "../src/daemon/core/workspaces.ts"
import { ApiError } from "../src/daemon/errors.ts"
import type { Vm, VmSpec } from "../src/daemon/vm/vm.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

function fakeVms(ctx: Ctx) {
  const booted: { spec: VmSpec; destroyed: boolean; calls: unknown[]; exit: () => void }[] = []
  ctx.bootVm = async (spec) => {
    let exit = () => {}
    const exited = new Promise<void>((resolve) => (exit = resolve))
    const record = { spec, destroyed: false, calls: [] as unknown[], exit }
    booted.push(record)
    return {
      exited,
      destroy: () => (record.destroyed = true),
      exec: {
        call: async (method: string, params: { repo: string; kind: string }) => {
          record.calls.push({ method, ...params })
          if (params.repo === "broken") throw new Error("not a git repository")
          return { output: `${params.kind} of ${params.repo}`, exitCode: 0, truncated: false }
        },
      },
    } as unknown as Vm
  }
  return booted
}

const workspaceDir = (ctx: Ctx, workspaceId: string) => join(getWorkspace(ctx, workspaceId)!.fs_path, "workspace")

test("git status and diff run in one read-only Inspect VM per workspace", async () => {
  const w = world()
  const booted = fakeVms(w.ctx)
  mkdirSync(join(workspaceDir(w.ctx, w.teamWs), "apps/web"), { recursive: true })
  const api = client(w.ctx, w.bob)
  expect(await api.json("GET", `/api/workspaces/${w.teamWs}/git/status`)).toEqual({ output: "status of .", exitCode: 0, truncated: false })
  expect(await api.json("GET", `/api/workspaces/${w.teamWs}/git/diff?repo=apps/web`)).toMatchObject({ output: "diff of apps/web" })
  expect(booted).toHaveLength(1)
  expect(booted[0]!.spec).toMatchObject({ kind: "inspect" })
  expect(booted[0]!.spec.share).toMatch(new RegExp(`${w.teamWs}/workspace$`))
  expect(booted[0]!.spec.egress).toBeUndefined()
  expect(booted[0]!.calls).toEqual([
    { method: "git_inspect", repo: ".", kind: "status" },
    { method: "git_inspect", repo: "apps/web", kind: "diff" },
  ])
})

test("repo paths can't escape the workspace or point into .git, and outsiders are refused", async () => {
  const w = world()
  const booted = fakeVms(w.ctx)
  const api = client(w.ctx, w.bob)
  for (const repo of ["../other", "a/../../b", "/etc", "repo/.git", ".git"]) {
    expect((await api("GET", `/api/workspaces/${w.teamWs}/git/status?repo=${encodeURIComponent(repo)}`)).status, repo).toBe(400)
  }
  expect((await client(w.ctx, w.carol)("GET", `/api/workspaces/${w.teamWs}/git/status`)).status).toBe(404)
  expect((await client(w.ctx, w.root)("GET", `/api/workspaces/${w.teamWs}/git/diff`)).status).toBe(404)
  expect(booted).toHaveLength(0)
  mkdirSync(join(workspaceDir(w.ctx, w.teamWs), "broken"))
  expect((await api("GET", `/api/workspaces/${w.teamWs}/git/status?repo=broken`)).status).toBe(502)
})

test("a repo path that is missing or not a folder is refused in plain words before any VM starts", async () => {
  const w = world()
  const booted = fakeVms(w.ctx)
  const root = workspaceDir(w.ctx, w.teamWs)
  mkdirSync(join(root, "real"))
  writeFileSync(join(root, "notes.txt"), "x")
  symlinkSync("real", join(root, "link"))
  const api = client(w.ctx, w.bob)
  const answer = async (repo: string) => {
    const res = await api("GET", `/api/workspaces/${w.teamWs}/git/status?repo=${repo}`)
    return { status: res.status, message: ((await res.json()) as { error: { message: string } }).error.message }
  }
  expect(await answer("gone/repo")).toEqual({ status: 404, message: "The folder gone/repo was not found." })
  expect(await answer("notes.txt")).toEqual({ status: 400, message: "notes.txt is not a folder." })
  expect(await answer("link")).toEqual({ status: 400, message: "link is not a folder." })
  chmodSync(join(root, "real"), 0)
  try {
    expect(await answer("real")).toEqual({ status: 403, message: "File permissions don't let hortus open real." })
  } finally {
    chmodSync(join(root, "real"), 0o700)
  }
  expect(booted).toHaveLength(0)
})

test("the pool keeps at most max_inspect VMs, evicting the least recently used", async () => {
  const w = world()
  const booted = fakeVms(w.ctx)
  const third = createWorkspace(w.ctx, w.alice, { name: "third", ownerKind: "user", ownerId: w.alice.id })
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  try {
    await gitInspect(w.ctx, w.alice, w.teamWs, ".", "status")
    vi.advanceTimersByTime(1000)
    await gitInspect(w.ctx, w.alice, w.aliceWs, ".", "status")
    vi.advanceTimersByTime(1000)
    await gitInspect(w.ctx, w.alice, w.teamWs, ".", "status")
    vi.advanceTimersByTime(1000)
    await gitInspect(w.ctx, w.alice, third, ".", "status")
    await vi.advanceTimersByTimeAsync(0)
    expect(booted.map((vm) => vm.destroyed)).toEqual([false, true, false])
    expect([...w.ctx.runtime.inspectVms.keys()]).toEqual([w.teamWs, third])

    await vi.advanceTimersByTimeAsync(59_000)
    expect(w.ctx.runtime.inspectVms.size).toBe(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(w.ctx.runtime.inspectVms.size).toBe(0)
    expect(booted.every((vm) => vm.destroyed)).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

test("a VM that died or failed to boot is replaced on the next request", async () => {
  const w = world()
  const booted = fakeVms(w.ctx)
  await gitInspect(w.ctx, w.bob, w.teamWs, ".", "status")
  booted[0]!.exit()
  await new Promise((resolve) => setImmediate(resolve))
  expect(w.ctx.runtime.inspectVms.size).toBe(0)
  await gitInspect(w.ctx, w.bob, w.teamWs, ".", "status")
  expect(booted).toHaveLength(2)

  w.ctx.runtime.destroyInspectVm(w.teamWs)
  w.ctx.bootVm = async () => {
    throw new ApiError(507, "host_disk_low", "The server is low on disk space, so new sandboxes can't start.")
  }
  await expect(gitInspect(w.ctx, w.bob, w.teamWs, ".", "status")).rejects.toMatchObject({ status: 507, code: "host_disk_low" })
  expect(w.ctx.runtime.inspectVms.size).toBe(0)
})

test("deleting a workspace destroys its Inspect VM", async () => {
  const w = world()
  const booted = fakeVms(w.ctx)
  await gitInspect(w.ctx, w.alice, w.aliceWs, ".", "status")
  await deleteWorkspace(w.ctx, w.alice, w.aliceWs)
  await new Promise((resolve) => setImmediate(resolve))
  expect(booted[0]!.destroyed).toBe(true)
  expect(w.ctx.runtime.inspectVms.size).toBe(0)
})
