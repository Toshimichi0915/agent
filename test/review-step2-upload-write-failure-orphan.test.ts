import { expect, test, vi } from "vitest"

const failing = vi.hoisted(() => ({ on: false }))

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>()
  const writeSync = ((fd: number, ...rest: unknown[]) => {
    if (failing.on && real.readlinkSync(`/proc/self/fd/${fd}`).includes("/uploads/")) {
      ;(real.writeSync as (...args: unknown[]) => number)(fd, Buffer.from("partial"))
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", errno: -28, syscall: "write" })
    }
    return (real.writeSync as (...args: unknown[]) => number)(fd, ...rest)
  }) as typeof real.writeSync
  return { ...real, default: { ...real, writeSync }, writeSync }
})

const { readdirSync } = await import("node:fs")
const { join } = await import("node:path")
const { getWorkspace } = await import("../src/daemon/core/acl.ts")
const { createUpload } = await import("../src/daemon/core/uploads.ts")
const { world } = await import("./helpers.ts")
const { reviewContext } = await import("./review-step2-helpers.ts")

test("an upload whose write fails leaves no unlisted, undeletable file behind in uploads/", async () => {
  const w = world(reviewContext())
  const dir = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "uploads")
  failing.on = true
  try {
    await expect(
      createUpload(w.ctx, w.bob, w.teamWs, { filename: "data.bin", mimeType: "application/octet-stream", data: Buffer.alloc(1024 * 1024, 0) }),
    ).rejects.toMatchObject({
      status: 507,
      code: "host_disk_low",
    })
  } finally {
    failing.on = false
  }
  expect(w.ctx.db.all("SELECT id FROM workspace_uploads WHERE workspace_id = ?", w.teamWs)).toEqual([])
  expect(readdirSync(dir)).toEqual([])
})
