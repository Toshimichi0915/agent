import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { join } from "node:path"
import { expect, test } from "vitest"

import { setUserDisabled } from "../src/daemon/core/users.ts"
import { updateWorkspace } from "../src/daemon/core/workspaces.ts"
import { removeSshKey } from "../src/daemon/ssh/keys.ts"
import { SAY } from "../src/daemon/ssh/shells.ts"
import { client } from "./client.ts"
import { closed, identityFile, openssh, run, sshWorld } from "./ssh-helpers.ts"
import { cleanup } from "./vm-helpers.ts"

test("a command over SSH runs in the workspace folder and reports its output and exit code", async () => {
  const w = await sshWorld()
  writeFileSync(join(w.ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", w.teamWs)!.fs_path, "workspace", "hello.txt"), "hi there")
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  const ran = await run(ssh, "cat hello.txt; echo oops >&2; exit 3")
  expect(ran).toEqual({ stdout: "hi there", stderr: "oops\n", code: 3, signal: null })
  expect(w.vms).toHaveLength(1)
  expect(w.vms[0]!.spec).toMatchObject({ kind: "shell", home: expect.stringContaining(join(".shell_homes", w.teamWs, w.bob.id)) })
})

test("a command still runs when the person's ssh has no input to send, as with ssh -n or a script", async () => {
  const w = await sshWorld()
  const file = identityFile(w.ctx.paths.home, w.keys.bob.private)
  expect((await openssh(w.ssh.port, file, `${w.teamWs}@127.0.0.1`, "echo ran", ["-n"])).stdout).toBe("ran\n")
})

test("a key nobody registered is refused before the workspace is looked at", async () => {
  const w = await sshWorld()
  const { private: stranger } = (await import("ssh2")).default.utils.generateKeyPairSync("ed25519")
  await expect(w.connect({ id: "x", private: stranger, public: "" }, w.teamWs)).rejects.toThrow(/authentication methods failed/)
  expect(w.vms).toHaveLength(0)
})

test("a member of another workspace and a missing workspace get the same answer after signing in", async () => {
  const w = await sshWorld()
  for (const workspaceId of [w.aliceWs, "w_doesnotexist"]) {
    const ssh = await w.connect(w.keys.bob, workspaceId)
    const ran = await run(ssh, "true")
    expect(ran.stderr.trim()).toBe(SAY.noAccess)
    expect(ran.code).toBe(1)
  }
  expect(w.vms).toHaveLength(0)
})

test("OpenSSH shows the reason a connection was refused", async () => {
  const w = await sshWorld()
  const file = identityFile(w.ctx.paths.home, w.keys.bob.private)
  expect((await openssh(w.ssh.port, file, `${w.aliceWs}@127.0.0.1`, "true")).stderr).toContain(SAY.noAccess)
})

test("SSH is refused with an explanation when a Workspace Admin turned it off", async () => {
  const w = await sshWorld()
  updateWorkspace(w.ctx, w.alice, w.teamWs, { sshEnabled: false })
  const ran = await run(await w.connect(w.keys.bob, w.teamWs), "true")
  expect(ran.stderr.trim()).toBe(SAY.sshOff)
})

test("one person's connections share one sandbox and another member gets their own", async () => {
  const w = await sshWorld()
  const first = await w.connect(w.keys.bob, w.teamWs)
  const second = await w.connect(w.keys.bob, w.teamWs)
  await Promise.all([run(first, "true"), run(second, "true")])
  expect(w.vms).toHaveLength(1)
  await run(await w.connect(w.keys.alice, w.teamWs), "true")
  expect(w.vms).toHaveLength(2)
  expect(w.vms[1]!.spec.home).toContain(w.alice.id)
})

test("a sandbox stays warm after the last connection closes and the next connection reuses it", async () => {
  const w = await sshWorld()
  const first = await w.connect(w.keys.bob, w.teamWs)
  await run(first, "true")
  first.end()
  await closed(first)
  await expect.poll(() => (client(w.ctx, w.bob) as never, [...w.ctx.runtime.shells.values()][0]?.conns.size)).toBe(0)
  const again = await w.connect(w.keys.bob, w.teamWs)
  await run(again, "true")
  expect(w.vms).toHaveLength(1)
  expect(w.vms[0]!.destroyed).toBe(false)
})

test("deleting the key a connection used closes it and stops the sandbox", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "true")
  const gone = closed(ssh)
  removeSshKey(w.ctx, w.bob, w.keys.bob.id)
  await gone
  expect(w.vms[0]!.destroyed).toBe(true)
  expect(w.ctx.runtime.shells.size).toBe(0)
})

test("disabling a user stops their sandboxes", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "true")
  const gone = closed(ssh)
  setUserDisabled(w.ctx, w.root, w.bob.id, true)
  await gone
  expect(w.vms[0]!.destroyed).toBe(true)
})

test("a terminal session gets a login shell with a real terminal type", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  const ran = await run(ssh, null, { pty: true, input: "echo term=$TERM; tty; exit 4\n" })
  expect(ran.stdout).toContain("term=xterm-256color")
  expect(ran.stdout).toMatch(/\/dev\/pts\/\d+/)
  expect(ran.code).toBe(4)
})

test("local port forwarding reaches the sandbox's own loopback but nothing else", async () => {
  const w = await sshWorld()
  const server = createServer((socket) => socket.end("hello from the dev server"))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => server.close())
  const port = (server.address() as AddressInfo).port
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  const forward = (host: string) =>
    new Promise<string>((resolve, reject) =>
      ssh.forwardOut("127.0.0.1", 0, host, port, (error, stream) => {
        if (error) return reject(error)
        let text = ""
        stream.on("data", (chunk: Buffer) => (text += chunk)).on("close", () => resolve(text))
      }),
    )
  expect(await forward("localhost")).toBe("hello from the dev server")
  await expect(forward("10.0.0.1")).rejects.toThrow()
})

test("SFTP lists and reads files in the workspace", async () => {
  const w = await sshWorld()
  const fsPath = w.ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", w.teamWs)!.fs_path
  writeFileSync(join(fsPath, "workspace", "notes.md"), "# notes")
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  const sftp = await new Promise<import("ssh2").SFTPWrapper>((resolve, reject) => ssh.sftp((error, s) => (error ? reject(error) : resolve(s))))
  const names = await new Promise<string[]>((resolve, reject) =>
    sftp.readdir(".", (error, list) => (error ? reject(error) : resolve(list.map((e) => e.filename)))),
  )
  expect(names).toContain("notes.md")
  await new Promise<void>((resolve, reject) => sftp.writeFile("from-sftp.txt", "uploaded", (error) => (error ? reject(error) : resolve())))
  expect(readFileSync(join(fsPath, "workspace", "from-sftp.txt"), "utf8")).toBe("uploaded")
})

test("resetting a connected member's home folder needs confirmation, then closes the connection and removes the folder", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "touch ~/.marker")
  const home = w.vms[0]!.spec.home!
  expect(existsSync(join(home, ".marker"))).toBe(true)
  const alice = client(w.ctx, w.alice)
  expect((await alice("POST", `/api/workspaces/${w.teamWs}/shell/home/reset`, { userId: w.bob.id })).status).toBe(409)
  const gone = closed(ssh)
  expect((await alice("POST", `/api/workspaces/${w.teamWs}/shell/home/reset?disconnect=true`, { userId: w.bob.id })).status).toBe(200)
  await gone
  expect(existsSync(home)).toBe(false)
})

test("a member can't reset someone else's home folder", async () => {
  const w = await sshWorld()
  const bob = client(w.ctx, w.bob)
  expect((await bob("POST", `/api/workspaces/${w.teamWs}/shell/home/reset`, { userId: w.alice.id })).status).toBe(403)
})

test("clearing the cache is refused while someone is connected over SSH", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "true")
  const res = await client(w.ctx, w.alice)("POST", `/api/workspaces/${w.teamWs}/cache/clear`)
  expect(res.status).toBe(409)
  expect(((await res.json()) as { error: { message: string } }).error.message).toContain("Another member is connected")
})
