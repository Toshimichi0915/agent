import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import type { FileListing } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { addSession, sessionOf, world, type World } from "./helpers.ts"

function tree(w: World, workspaceId = w.teamWs) {
  const root = join(getWorkspace(w.ctx, workspaceId)!.fs_path, "workspace")
  mkdirSync(join(root, "repo/.git/objects"), { recursive: true })
  mkdirSync(join(root, "repo/src"), { recursive: true })
  mkdirSync(join(root, "docs"))
  writeFileSync(join(root, "repo/.git/config"), "[core]\n")
  writeFileSync(join(root, "repo/src/main.ts"), "export const x = 1\n")
  writeFileSync(join(root, "README.md"), "# hello\n")
  writeFileSync(join(root, "page.html"), "<script>alert(1)</script>")
  symlinkSync("/etc/passwd", join(root, "passwd-link"))
  symlinkSync("/etc", join(root, "etc-link"))
  return root
}

test("directory listings flag repositories, hide .git and never follow symlinks", async () => {
  const w = world()
  tree(w)
  const api = client(w.ctx, w.bob)
  const top = await api.json<FileListing>("GET", `/api/workspaces/${w.teamWs}/files/`)
  expect(top.hasGit).toBe(false)
  expect(top.entries.map((e) => [e.name, e.type, e.hasGit])).toEqual([
    ["docs", "dir", false],
    ["repo", "dir", true],
    ["README.md", "file", false],
    ["etc-link", "symlink", false],
    ["page.html", "file", false],
    ["passwd-link", "symlink", false],
  ])
  const repo = await api.json<FileListing>("GET", `/api/workspaces/${w.teamWs}/files/repo`)
  expect(repo).toMatchObject({ path: "repo", hasGit: true })
  expect(repo.entries.map((e) => e.name)).toEqual(["src"])

  for (const path of ["repo/.git", "repo/.git/config", "passwd-link", "etc-link/passwd", "missing", "README.md/x"]) {
    expect((await api("GET", `/api/workspaces/${w.teamWs}/files/${path}`)).status, path).toBe(404)
  }
  for (const path of ["..%2F..%2Fdb.sqlite", "repo%2F..%2F..%2F..%2Fdb.sqlite", "a%00b", "%E0%A4%A"]) {
    expect((await api("GET", `/api/workspaces/${w.teamWs}/files/${path}`)).status, path).toBe(400)
  }
})

test("file content is served inert and downloads are attachments", async () => {
  const w = world()
  const root = tree(w)
  const api = client(w.ctx, w.bob)
  const view = await api("GET", `/api/workspaces/${w.teamWs}/files/page.html`)
  expect(view.headers.get("content-type")).toBe("text/plain; charset=utf-8")
  expect(view.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
  expect(view.headers.get("x-content-type-options")).toBe("nosniff")
  expect(await view.text()).toBe("<script>alert(1)</script>")

  const download = await api("GET", `/api/workspaces/${w.teamWs}/download/repo/src/main.ts`)
  expect(download.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''main.ts")
  expect(download.headers.get("content-type")).toBe("application/octet-stream")
  expect(await download.text()).toBe("export const x = 1\n")
  expect((await api("GET", `/api/workspaces/${w.teamWs}/download/docs`)).status).toBe(400)

  writeFileSync(join(root, "big.log"), Buffer.alloc(1024 * 1024 + 10, "a"))
  writeFileSync(join(root, "empty"), "")
  const big = await api("GET", `/api/workspaces/${w.teamWs}/files/big.log`)
  expect(big.headers.get("x-hortus-truncated")).toBe("1")
  expect((await big.arrayBuffer()).byteLength).toBe(1024 * 1024)
  expect((await (await api("GET", `/api/workspaces/${w.teamWs}/download/big.log`)).arrayBuffer()).byteLength).toBe(1024 * 1024 + 10)
  expect(await (await api("GET", `/api/workspaces/${w.teamWs}/files/empty`)).text()).toBe("")
})

test("FIFOs don't hang the browser or downloads", async () => {
  const w = world()
  const root = tree(w)
  execFileSync("mkfifo", [join(root, "pipe")])
  const api = client(w.ctx, w.bob)
  expect((await api("GET", `/api/workspaces/${w.teamWs}/files/pipe`)).status).toBe(404)
  expect((await api("GET", `/api/workspaces/${w.teamWs}/download/pipe`)).status).toBe(404)
})

test("only workspace members reach files", async () => {
  const w = world()
  tree(w)
  for (const outsider of [w.carol, w.root]) {
    const api = client(w.ctx, outsider)
    expect((await api("GET", `/api/workspaces/${w.teamWs}/files/README.md`)).status).toBe(404)
    expect((await api("DELETE", `/api/workspaces/${w.teamWs}/files/README.md`)).status).toBe(404)
    expect((await api("POST", `/api/workspaces/${w.teamWs}/cache/clear`)).status).toBe(404)
    expect((await api("GET", `/api/workspaces/${w.teamWs}/usage`)).status).toBe(404)
  }
})

test("delete removes files, symlinks and trees but refuses the root and .git", async () => {
  const w = world()
  const root = tree(w)
  mkdirSync(join(root, "locked/inner"), { recursive: true })
  writeFileSync(join(root, "locked/inner/file"), "x")
  chmodSync(join(root, "locked/inner"), 0o000)
  const api = client(w.ctx, w.bob)
  const del = (path: string) => api("DELETE", `/api/workspaces/${w.teamWs}/files/${path}`).then((r) => r.status)

  expect(await del("")).toBe(400)
  expect(await del("repo/.git")).toBe(404)
  expect(await del("repo/.git/config")).toBe(404)
  expect(await del("missing")).toBe(404)
  expect(await del("etc-link/hostname")).toBe(404)

  expect(await del("passwd-link")).toBe(200)
  expect(existsSync("/etc/passwd")).toBe(true)
  expect(await del("README.md")).toBe(200)
  expect(await del("locked")).toBe(200)
  expect(await del("repo")).toBe(200)
  expect(readdirSync(root).sort()).toEqual(["docs", "etc-link", "page.html"])
})

test("deleting evicts idle Plan VMs, spares Execution VMs and bumps the mutation generation", async () => {
  const w = world()
  tree(w)
  const destroyed: string[] = []
  const vm = (name: string, workspaceId: string, opts: Parameters<typeof addSession>[2]) => {
    const id = addSession(w.ctx, workspaceId, opts)
    w.ctx.runtime.sessionVms.set(id, { vm: {} as never, destroy: () => destroyed.push(name) })
    return id
  }
  vm("idle-plan", w.teamWs, { mode: "plan", status: "waiting" })
  vm("running-plan", w.teamWs, { mode: "plan", status: "running" })
  vm("idle-exec", w.teamWs, { mode: "execution", status: "waiting" })
  vm("other-workspace", w.aliceWs, { mode: "plan", status: "waiting" })

  await client(w.ctx, w.bob).json("DELETE", `/api/workspaces/${w.teamWs}/files/README.md`)
  expect(destroyed).toEqual(["idle-plan"])
  expect(w.ctx.runtime.mutationGen.get(w.teamWs)).toBe(2)
  expect(w.ctx.runtime.mutationGen.get(w.aliceWs)).toBeUndefined()
})

test("clear cache empties and recreates the cache, evicts idle VMs, and refuses while a session runs", async () => {
  const w = world()
  const cache = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "cache")
  mkdirSync(join(cache, "gomod/pkg"), { recursive: true })
  writeFileSync(join(cache, "gomod/pkg/readonly"), "x")
  chmodSync(join(cache, "gomod/pkg"), 0o555)
  writeFileSync(join(cache, "stray"), "x")
  const api = client(w.ctx, w.bob)

  const running = addSession(w.ctx, w.teamWs, { mode: "execution", status: "running" })
  expect(await status(api.json("POST", `/api/workspaces/${w.teamWs}/cache/clear`))).toBe(409)
  expect(existsSync(join(cache, "stray"))).toBe(true)

  w.ctx.db.run("UPDATE sessions SET status = 'waiting' WHERE id = ?", running)
  let destroyed = false
  w.ctx.runtime.sessionVms.set(running, { vm: {} as never, destroy: () => (destroyed = true) })
  await api.json("POST", `/api/workspaces/${w.teamWs}/cache/clear`)
  expect(readdirSync(cache).sort()).toEqual(["cargo", "gomod", "npm", "pip", "xdg"])
  expect(readdirSync(join(cache, "gomod"))).toEqual([])
  expect(destroyed).toBe(true)
  expect(sessionOf(w.ctx, running).status).toBe("waiting")
})
