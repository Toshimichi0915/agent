import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { measureTree } from "../src/daemon/core/disk.ts"
import { deleteWorkspace } from "../src/daemon/core/workspaces.ts"
import { now, removeTree } from "../src/daemon/fs-safe.ts"
import { createTools } from "../src/exec/tools.ts"
import type { FileListing } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"
import { tempDir } from "./review-step2-helpers.ts"

const latin1 = (dir: string | Buffer, bytes = 0) => {
  const path = Buffer.concat([typeof dir === "string" ? Buffer.from(dir) : dir, Buffer.from("/caf"), Buffer.from([0xe9]), Buffer.from(".txt")])
  writeFileSync(path, Buffer.alloc(bytes, 1))
  return path
}

test("safe recursive delete removes entries whose names are not valid UTF-8", () => {
  const root = join(tempDir("nonutf8-"), "tree")
  mkdirSync(join(root, "sub"), { recursive: true })
  latin1(join(root, "sub"))
  expect(() => now(removeTree(root))).not.toThrow()
  expect(existsSync(root)).toBe(false)
})

test("Explorer delete can remove a folder holding a file with a Latin-1 name (e.g. from an old zip)", async () => {
  const w = world()
  const workspace = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  mkdirSync(join(workspace, "unzipped"))
  latin1(join(workspace, "unzipped"))
  const res = await client(w.ctx, w.bob)("DELETE", `/api/workspaces/${w.teamWs}/files/unzipped`)
  expect(res.status).toBe(200)
  expect(existsSync(join(workspace, "unzipped"))).toBe(false)
})

test("the Explorer lists such a file instead of hiding it", async () => {
  const w = world()
  const workspace = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  latin1(workspace)
  const listing = await client(w.ctx, w.bob).json<FileListing>("GET", `/api/workspaces/${w.teamWs}/files/`)
  expect(listing.entries).toHaveLength(1)
  expect(listing.entries[0]).toMatchObject({ name: "caf\uFFFD.txt", type: "file" })
})

test("the name the Explorer shows for such an entry opens, downloads and deletes it, after any entry really named that way", async () => {
  const w = world()
  const workspace = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  const folder = Buffer.concat([Buffer.from(`${workspace}/d`), Buffer.from([0xef]), Buffer.from("r")])
  mkdirSync(folder)
  const stored = latin1(folder, 3)
  writeFileSync(Buffer.concat([folder, Buffer.from("/caf\uFFFD.txt")]), "literal")
  const api = client(w.ctx, w.bob)
  const url = (kind: string) => `/api/workspaces/${w.teamWs}/${kind}/${encodeURIComponent("d\uFFFDr")}/${encodeURIComponent("caf\uFFFD.txt")}`

  expect(await (await api("GET", url("files"))).text()).toBe("literal")
  expect((await api("DELETE", url("files"))).status).toBe(200)
  expect(Buffer.from(await (await api("GET", url("download"))).arrayBuffer())).toEqual(Buffer.alloc(3, 1))
  expect((await api("DELETE", url("files"))).status).toBe(200)
  expect(existsSync(stored)).toBe(false)
  expect((await api("DELETE", url("files"))).status).toBe(404)
})

test("the quota walker counts files whose names are not valid UTF-8", async () => {
  const root = tempDir("nonutf8-quota-")
  latin1(root, 4 * 1024 * 1024)
  expect(await measureTree(root)).toBeGreaterThanOrEqual(4 * 1024 * 1024)
})

test("deleting a workspace that holds such a file leaves nothing behind", async () => {
  const w = world()
  const ws = getWorkspace(w.ctx, w.aliceWs)!
  latin1(join(ws.fs_path, "workspace"))
  await deleteWorkspace(w.ctx, w.alice, ws.id).catch(() => {})
  expect(readdirSync(join(ws.fs_path, "..")).filter((name) => name.includes(ws.id))).toEqual([])
})

test("guest LS shows such a file and Glob and Grep pass over it without failing", async () => {
  const root = tempDir("nonutf8-guest-")
  for (const dir of ["workspace", "uploads"]) mkdirSync(join(root, dir))
  latin1(join(root, "workspace"), 8)
  writeFileSync(join(root, "workspace", "plain.txt"), "needle\n")
  const tools = createTools({
    workspace: join(root, "workspace"),
    uploads: join(root, "uploads"),
    forbidden: [join(root, "secrets")],
    retryStale: false,
    env: {},
  })
  const signal = new AbortController().signal
  expect((await tools.ls({}, signal)).entries.map((entry) => entry.name)).toEqual(["caf\uFFFD.txt", "plain.txt"])
  expect((await tools.glob({ pattern: "**" }, signal)).paths).toEqual([join(root, "workspace", "plain.txt")])
  expect((await tools.grep({ pattern: "needle" }, signal)).matches).toHaveLength(1)
})
