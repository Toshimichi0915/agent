import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { enforceDisk } from "../src/daemon/core/disk.ts"
import { egressFor } from "../src/daemon/core/egress.ts"
import { removeGroupMember } from "../src/daemon/core/groups.ts"
import { deleteWorkspace, updateWorkspace } from "../src/daemon/core/workspaces.ts"
import { check } from "../src/daemon/net/firewall.ts"
import { removeSshKey } from "../src/daemon/ssh/keys.ts"
import { SAY, sweepShellHomes, workspaceHomes } from "../src/daemon/ssh/shells.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"
import { closed, run, sshWorld } from "./ssh-helpers.ts"

test("large transfers arrive complete in both directions", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  const down = await run(ssh, "head -c 3000000 /dev/zero | od -An -v -tx1 | wc -c")
  expect(down.stdout.trim()).toBe(String((3_000_000 / 16) * 49))
  const up = await run(ssh, "wc -c", { input: "x".repeat(2_500_000) })
  expect(up.stdout.trim()).toBe("2500000")
})

test("members see only their own sandbox, while Workspace Admins and System Admins see everyone's", async () => {
  const w = await sshWorld()
  await run(await w.connect(w.keys.bob, w.teamWs), "true")
  await run(await w.connect(w.keys.alice, w.teamWs), "true")
  const shellsSeenBy = async (user: typeof w.bob) =>
    ((await client(w.ctx, user).json("GET", "/api/snapshot")).shells as { userId: string }[]).map((s) => s.userId).sort()
  expect(await shellsSeenBy(w.bob)).toEqual([w.bob.id])
  expect(await shellsSeenBy(w.alice)).toEqual([w.alice.id, w.bob.id].sort())
  expect(await shellsSeenBy(w.root)).toEqual([w.alice.id, w.bob.id].sort())
  expect(await shellsSeenBy(w.carol)).toEqual([])
})

test("a member can stop their own sandbox from the Console but not someone else's; a Workspace Admin can stop any", async () => {
  const w = await sshWorld()
  const bobSsh = await w.connect(w.keys.bob, w.teamWs)
  await run(bobSsh, "true")
  await run(await w.connect(w.keys.alice, w.teamWs), "true")
  expect((await client(w.ctx, w.bob)("DELETE", `/api/workspaces/${w.teamWs}/shells/${w.alice.id}`)).status).toBe(403)
  const gone = closed(bobSsh)
  expect((await client(w.ctx, w.alice)("DELETE", `/api/workspaces/${w.teamWs}/shells/${w.bob.id}`)).status).toBe(200)
  await gone
  expect([...w.ctx.runtime.shells.values()].map((s) => s.userId)).toEqual([w.alice.id])
})

test("stopping a sandbox that has already stopped by itself succeeds", async () => {
  const w = await sshWorld()
  expect((await client(w.ctx, w.bob)("DELETE", `/api/workspaces/${w.teamWs}/shells/${w.bob.id}`)).status).toBe(200)
})

test("turning SSH off for a workspace closes its connections", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "true")
  const gone = closed(ssh)
  updateWorkspace(w.ctx, w.alice, w.teamWs, { sshEnabled: false })
  await gone
  expect(w.vms[0]!.destroyed).toBe(true)
})

test("only a Workspace Admin turns SSH on or off, and only a System Admin lets sandboxes reach internal networks", async () => {
  const w = await sshWorld()
  const bob = client(w.ctx, w.bob)
  const alice = client(w.ctx, w.alice)
  expect((await bob("PATCH", `/api/workspaces/${w.teamWs}`, { sshEnabled: false })).status).toBe(403)
  expect((await alice("PATCH", `/api/workspaces/${w.teamWs}`, { sshEnabled: false })).status).toBe(200)
  expect((await alice("PATCH", `/api/workspaces/${w.teamWs}`, { sshAllowInternalEgress: true })).status).toBe(403)
  expect((await client(w.ctx, w.root)("PATCH", `/api/workspaces/${w.teamWs}`, { sshAllowInternalEgress: true })).status).toBe(200)
  expect((await alice.json("GET", "/api/snapshot")).workspaces.find((x: { id: string }) => x.id === w.teamWs)).toMatchObject({
    sshEnabled: false,
    sshAllowInternalEgress: true,
  })
})

test("sandboxes reach only the public internet unless a System Admin allows the workspace's internal ranges", () => {
  const w = world()
  updateWorkspace(w.ctx, w.root, w.teamWs, { egressAllowCidrs: [{ cidr: "10.1.0.0/16" }] })
  w.ctx.config.network.egress_allow_cidrs = [{ cidr: "10.2.0.0/16" }]
  const shell = egressFor(w.ctx, { allow: "shell", workspaceId: w.teamWs })
  const verdicts = () => ["10.1.0.5", "10.2.0.5", "151.101.1.1"].map((ip) => check(shell.policy(), ip, 443))
  expect(verdicts()).toEqual(["not_public", "not_public", "allowed"])
  updateWorkspace(w.ctx, w.root, w.teamWs, { sshAllowInternalEgress: true })
  expect(verdicts()).toEqual(["allowed", "allowed", "allowed"])
})

test("removing someone from a group stops their sandboxes there and deletes their home folder", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "touch ~/.marker")
  const home = w.vms[0]!.spec.home!
  const gone = closed(ssh)
  removeGroupMember(w.ctx, w.root, w.team, w.bob.id)
  await gone
  await expect.poll(() => existsSync(home)).toBe(false)
})

test("deleting a workspace stops its sandboxes and deletes every home folder", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.alice, w.aliceWs)
  await run(ssh, "true")
  const gone = closed(ssh)
  await deleteWorkspace(w.ctx, w.alice, w.aliceWs)
  await gone
  expect(existsSync(workspaceHomes(w.ctx, w.aliceWs))).toBe(false)
})

test("home folders count toward the quota, and going over it stops sandboxes and tells the admins and the person", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "head -c 2000000 /dev/zero > ~/big")
  w.ctx.runtime.usage.clear()
  const usage = await client(w.ctx, w.bob).json("GET", `/api/workspaces/${w.teamWs}/usage`)
  expect(usage.shell).toBeGreaterThanOrEqual(2_000_000)
  expect(usage.shellHomes).toEqual([{ userId: w.bob.id, bytes: usage.shell }])
  w.ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", w.teamWs)
  const gone = closed(ssh)
  await enforceDisk(w.ctx)
  await gone
  expect(w.vms[0]!.destroyed).toBe(true)
  const notified = w.ctx.db.all<{ user_id: string }>("SELECT user_id FROM notifications WHERE event_type = 'quota_exceeded'").map((n) => n.user_id)
  expect(notified.sort()).toEqual([w.alice.id, w.bob.id].sort())
  const refused = await run(await w.connect(w.keys.bob, w.teamWs), "true")
  expect(refused.stderr.trim()).toBe(SAY.overQuota)
})

test("members see only their own home folder's size, Workspace Admins see everyone's", async () => {
  const w = await sshWorld()
  await run(await w.connect(w.keys.bob, w.teamWs), "echo hi > ~/a")
  await run(await w.connect(w.keys.alice, w.teamWs), "echo hi > ~/a")
  w.ctx.runtime.usage.clear()
  const homesSeenBy = async (user: typeof w.bob) =>
    ((await client(w.ctx, user).json("GET", `/api/workspaces/${w.teamWs}/usage`)).shellHomes as { userId: string }[]).map((h) => h.userId).sort()
  expect(await homesSeenBy(w.bob)).toEqual([w.bob.id])
  expect(await homesSeenBy(w.alice)).toEqual([w.alice.id, w.bob.id].sort())
})

test("after the last connection closes the sandbox shows as idle with the time it will stop", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "true")
  ssh.end()
  await closed(ssh)
  const bob = client(w.ctx, w.bob)
  await expect.poll(async () => (await bob.json("GET", "/api/snapshot")).shells[0]?.state).toBe("idle")
  const stopsAt = Date.parse((await bob.json("GET", "/api/snapshot")).shells[0].stopsAt)
  expect(stopsAt - Date.now()).toBeGreaterThan(9 * 60_000)
})

test("when every sandbox slot is taken, an idle sandbox makes way but a connected one never does", async () => {
  const w = await sshWorld()
  w.ctx.config.vm.max_shell = 1
  const bob = await w.connect(w.keys.bob, w.teamWs)
  await run(bob, "true")
  const refused = await run(await w.connect(w.keys.alice, w.teamWs), "true")
  expect(refused.stderr).toContain("All 1 SSH sandboxes on this server are in use")
  bob.end()
  await closed(bob)
  await expect.poll(() => [...w.ctx.runtime.shells.values()][0]?.conns.size).toBe(0)
  expect((await run(await w.connect(w.keys.alice, w.teamWs), "echo in")).stdout).toBe("in\n")
  expect(w.vms[0]!.destroyed).toBe(true)
})

test("a sandbox that finishes starting after its key was deleted is thrown away", async () => {
  const w = await sshWorld()
  const boot = w.ctx.bootVm
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  w.ctx.bootVm = async (spec) => {
    const vm: Vm = await boot(spec)
    await held
    return vm
  }
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  const ran = run(ssh, "echo never")
  await expect.poll(() => w.vms.length).toBe(1)
  removeSshKey(w.ctx, w.bob, w.keys.bob.id)
  release()
  expect(await ran).toMatchObject({ stdout: "", code: 1, stderr: `${SAY.keyDeleted}\r\n` })
  expect(w.vms[0]!.destroyed).toBe(true)
  expect(w.ctx.runtime.shellSlots).toBe(0)
})

test("leftover home folders of deleted workspaces and former members are removed at startup", async () => {
  const w = await sshWorld()
  const root = join(w.ctx.workspacesRoot(), ".shell_homes")
  for (const dir of [join(root, "w_gone", "u_x"), join(root, w.teamWs, w.carol.id), join(root, w.teamWs, w.bob.id), join(root, w.teamWs, ".deleted-u_y-abc")])
    mkdirSync(dir, { recursive: true })
  writeFileSync(join(root, w.teamWs, w.bob.id, ".bashrc"), "")
  await sweepShellHomes(w.ctx)
  expect(existsSync(join(root, "w_gone"))).toBe(false)
  expect(existsSync(join(root, w.teamWs, w.carol.id))).toBe(false)
  expect(existsSync(join(root, w.teamWs, ".deleted-u_y-abc"))).toBe(false)
  expect(existsSync(join(root, w.teamWs, w.bob.id, ".bashrc"))).toBe(true)
})
