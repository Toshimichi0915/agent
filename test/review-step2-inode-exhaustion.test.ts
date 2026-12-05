import { expect, test, vi } from "vitest"

const statfs = vi.hoisted(() => ({ override: null as null | ((path: string) => object) }))

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>()
  const statfsSync = ((path: string, ...rest: unknown[]) =>
    statfs.override?.(path) ?? (real.statfsSync as (...args: unknown[]) => unknown)(path, ...rest)) as typeof real.statfsSync
  return { ...real, default: { ...real, statfsSync }, statfsSync }
})

const { hostDiskLow } = await import("../src/daemon/vm/vm.ts")
const { requireHostDisk } = await import("../src/daemon/core/disk.ts")
const { reviewContext } = await import("./review-step2-helpers.ts")

test("a host filesystem with free blocks but no free inodes is reported as low on disk", () => {
  const ctx = reviewContext()
  const GiB = 1024 ** 3
  try {
    statfs.override = () => ({ type: 0xef53, bsize: 4096, blocks: (500 * GiB) / 4096, bfree: 0, bavail: 0, files: 32_000_000, ffree: 16_000_000 })
    expect(hostDiskLow(ctx)).toBe(true)
    statfs.override = () => ({
      type: 0xef53,
      bsize: 4096,
      blocks: (500 * GiB) / 4096,
      bfree: (400 * GiB) / 4096,
      bavail: (400 * GiB) / 4096,
      files: 32_000_000,
      ffree: 0,
    })
    expect(hostDiskLow(ctx)).toBe(true)
    expect(() => requireHostDisk(ctx)).toThrow(expect.objectContaining({ status: 507, code: "host_disk_low" }))
    statfs.override = () => ({
      type: 0x9123683e,
      bsize: 4096,
      blocks: (500 * GiB) / 4096,
      bfree: (400 * GiB) / 4096,
      bavail: (400 * GiB) / 4096,
      files: 0,
      ffree: 0,
    })
    expect(hostDiskLow(ctx)).toBe(false)
  } finally {
    statfs.override = null
  }
})
