import { expect, test, vi } from "vitest"

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>()
  const lstatSync = ((path: string | Buffer, ...rest: unknown[]) => {
    const stat = (real.lstatSync as (...args: unknown[]) => import("node:fs").Stats)(path, ...rest)
    if (stat && String(path).endsWith("/far-future")) {
      stat.mtimeMs = 9_000_000_000_000_000_000
      stat.mtime = new Date(stat.mtimeMs)
    }
    return stat
  }) as typeof real.lstatSync
  return { ...real, default: { ...real, lstatSync }, lstatSync }
})

const { mkdirSync, readdirSync, readlinkSync, writeFileSync } = await import("node:fs")
const { join } = await import("node:path")
const { getWorkspace } = await import("../src/daemon/core/acl.ts")
const { client } = await import("./client.ts")
const { world } = await import("./helpers.ts")
const { reviewContext } = await import("./review-step2-helpers.ts")

function fdsOn(path: string): number {
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === path
    } catch {
      return false
    }
  }).length
}

test("a file with a timestamp outside JavaScript's Date range does not make its folder unlistable or leak the folder's fd", async () => {
  const w = world(reviewContext())
  const dir = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace", "src")
  mkdirSync(dir)
  writeFileSync(join(dir, "main.c"), "int main(){}\n")
  writeFileSync(join(dir, "far-future"), "")
  const api = client(w.ctx, w.bob)
  const res = await api("GET", `/api/workspaces/${w.teamWs}/files/src`)
  expect(fdsOn(dir)).toBe(0)
  expect(res.status).toBe(200)
  const listing = (await res.json()) as { entries: { name: string }[] }
  expect(listing.entries.map((e) => e.name).sort()).toEqual(["far-future", "main.c"])
})
