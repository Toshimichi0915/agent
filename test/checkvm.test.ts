import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { enforceDisk } from "../src/daemon/core/disk.ts"
import { clearCache } from "../src/daemon/core/files.ts"
import { createCredential, setResourceEnabled } from "../src/daemon/core/resources.ts"
import { newId } from "../src/daemon/crypto.ts"
import type { ScheduleRow } from "../src/daemon/db/rows.ts"
import { checkSandboxViews, restartCheckVm, stopCheckVm, whileClearingCache } from "../src/daemon/engine/checkvm.ts"
import { ApiError } from "../src/daemon/errors.ts"
import { addCheck, fakeCheckVms, linked, run } from "./check-helpers.ts"
import { envCredential, notificationsOf, world } from "./helpers.ts"
import { until } from "./web-helpers.ts"

const running = (ctx: Ctx, workspaceId: string) => () => (ctx.runtime.checkVms.get(workspaceId)?.running.size ?? 0) > 0

test("command checks share one warm sandbox: exit 0 is ok, 1 to 125 an anomaly, 126 and above or a signal a check error", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const outcome = async (command: string, mode: ScheduleRow["mode"] = "plan") => {
    const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: command, mode, prompt: mode === "script" ? null : "Look into it." }))
    return [result.outcome, result.exitCode, result.error]
  }
  expect(await outcome("echo fine")).toEqual(["ok", 0, null])
  expect(await outcome("exit 3")).toEqual(["anomaly", 3, null])
  expect(await outcome("exit 127")).toEqual(["check_error", 127, "The check command exited with code 127 (command not found)."])
  expect(await outcome("kill -9 $$")).toEqual(["check_error", null, "Stopped: it was killed, often because it ran out of memory."])
  expect(booted.length).toBe(1)
  expect(checkSandboxViews(ctx, alice)).toEqual([expect.objectContaining({ workspaceId: aliceWs, status: "running", runningChecks: 0, scheduleIds: [] })])

  const generation = () => ctx.runtime.mutationGen.get(aliceWs) ?? 0
  let before = generation()
  await outcome("true")
  expect(generation()).toBe(before)
  await outcome("exit 1")
  expect(generation()).toBe(before + 1)
  before = generation()
  await outcome("true", "script")
  expect(generation()).toBe(before + 1)
})

test("a check's credentials reach only that check, never override TMPDIR, are hidden in the output and make results PRIVATE", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api", ["TOKEN", "TMPDIR"]))
  const withToken = addCheck(ctx, aliceWs, { check_command: 'echo "token=$TOKEN tmp=$TMPDIR"', check_credential_ids: JSON.stringify([token]) })
  const without = addCheck(ctx, aliceWs, { check_command: 'echo "token=$TOKEN"' })

  expect(await run(ctx, without)).toMatchObject({ outcome: "ok", output: "token=\n", confidentiality: "PUBLIC" })
  const runId = newId("run")
  const first = await run(ctx, withToken, { runId })
  expect(first).toMatchObject({ outcome: "ok", confidentiality: "PRIVATE" })
  expect(first.output).toBe(`token=[REDACTED:TOKEN] tmp=${join(ctx.paths.home, "check-tmp-0", `hortus-check-${runId}`)}\n`)
  expect(statSync(join(booted[0]!.secretsDir, "check", withToken.id, "env.json")).mode & 0o777).toBe(0o400)
  expect(await run(ctx, without)).toMatchObject({ outcome: "ok", output: "token=\n", confidentiality: "PRIVATE" })
  expect(booted.length).toBe(1)
})

test("storage_state credentials are merged into the file HORTUS_STORAGE_STATE names", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const cookie = {
    name: "session",
    value: "s3cr3t-Session-Value-9f8e7d",
    domain: "app.test",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  }
  const login = createCredential(ctx, alice, {
    scope: `user:${alice.id}`,
    kind: "storage_state",
    name: "app-login",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: ["app.test"],
    storageState: { cookies: [cookie], origins: [] },
  })
  linked(ctx, alice, aliceWs, login)
  const schedule = addCheck(ctx, aliceWs, {
    check_command: 'node -e "console.log(require(process.env.HORTUS_STORAGE_STATE).cookies[0].name)"; cat "$HORTUS_STORAGE_STATE"',
    check_credential_ids: JSON.stringify([login]),
  })
  const result = await run(ctx, schedule)
  expect(result.outcome).toBe("ok")
  expect(result.output.startsWith("session\n")).toBe(true)
  expect(result.output).toContain("[REDACTED:app-login]")
  expect(result.output).not.toContain(cookie.value)
  expect(result.confidentiality).toBe("PRIVATE")
})

test("a check that runs too long or starts in a folder outside /workspace is a check error", async () => {
  const { ctx, aliceWs } = world()
  fakeCheckVms(ctx)
  const started = Date.now()
  const slow = { ...addCheck(ctx, aliceWs, { check_command: "sleep 30" }), check_timeout_s: 1 }
  expect(await run(ctx, slow)).toMatchObject({
    outcome: "check_error",
    error: "The check ran longer than its 1-second time limit and was stopped. Raise its time limit or make the command faster.",
  })
  expect(Date.now() - started).toBeLessThan(10_000)
  const missing = addCheck(ctx, aliceWs, { check_cwd: "missing" })
  expect(await run(ctx, missing)).toMatchObject({
    outcome: "check_error",
    error: `The check folder "missing" does not exist in /workspace. Create it, or change the check's folder in the schedule.`,
  })
})

test("cutting long output keeps its whole first 4 KB and last 12 KB when no credential was split by the cut", async () => {
  const { ctx, alice, aliceWs } = world()
  fakeCheckVms(ctx)
  const long = createCredential(ctx, alice, {
    scope: `user:${alice.id}`,
    kind: "env",
    name: "long",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [{ key: "LONG", value: "z".repeat(3000), secret: true }],
  })
  const command = "head -c 10000 /dev/zero | tr '\\0' a; head -c 30000 /dev/zero | tr '\\0' b"
  const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: command, check_credential_ids: JSON.stringify([linked(ctx, alice, aliceWs, long)]) }))
  expect(result.output).toBe(`${"a".repeat(4096)}\n...[truncated 23616 bytes]...\n${"b".repeat(12 * 1024)}`)
})

test("Stop skips the checks running in the sandbox and Restart boots a fresh one; only admins may do either", async () => {
  const { ctx, root, alice, bob, carol, teamWs } = world()
  const booted = fakeCheckVms(ctx)
  const pending = run(ctx, addCheck(ctx, teamWs, { check_command: "sleep 30" }))
  await until(running(ctx, teamWs), "the check to start")
  await expect(stopCheckVm(ctx, bob, teamWs)).rejects.toMatchObject({ status: 403 })
  await expect(stopCheckVm(ctx, carol, teamWs)).rejects.toMatchObject({ status: 404 })
  await stopCheckVm(ctx, alice, teamWs)
  expect(await pending).toMatchObject({ outcome: "skipped_vm_busy", error: null })
  expect(booted[0]!.destroyed).toBe(true)
  expect(ctx.runtime.checkVms.has(teamWs)).toBe(false)

  await restartCheckVm(ctx, root, teamWs)
  expect(booted.length).toBe(2)
  expect(ctx.runtime.checkVms.get(teamWs)?.state).toBe("running")
  await restartCheckVm(ctx, "operator", teamWs)
  expect(booted.map((vm) => vm.destroyed)).toEqual([true, true, false])
})

test("a check sandbox is visible only to members of its workspace and System Admins", async () => {
  const { ctx, root, alice, carol, aliceWs } = world()
  fakeCheckVms(ctx)
  await run(ctx, addCheck(ctx, aliceWs))
  expect(checkSandboxViews(ctx, alice).map((view) => view.workspaceId)).toEqual([aliceWs])
  expect(checkSandboxViews(ctx, root).map((view) => view.workspaceId)).toEqual([aliceWs])
  expect(checkSandboxViews(ctx, carol)).toEqual([])
})

test("revoking a mounted credential destroys the sandbox at once, and the other checks in it are skipped rather than failed", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api"))
  expect((await run(ctx, addCheck(ctx, aliceWs, { check_credential_ids: JSON.stringify([token]) }))).outcome).toBe("ok")
  const sibling = run(ctx, addCheck(ctx, aliceWs, { check_command: "sleep 30" }))
  await until(running(ctx, aliceWs), "the sibling check to start")
  setResourceEnabled(ctx, alice, aliceWs, "credential", token, false)
  expect(await sibling).toMatchObject({ outcome: "skipped_vm_busy" })
  expect(booted[0]!.destroyed).toBe(true)
})

test("switching off a credentialed schedule drains the sandbox after the checks running in it finish", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api"))
  const credentialed = addCheck(ctx, aliceWs, { check_credential_ids: JSON.stringify([token]) })
  await run(ctx, credentialed)
  const marker = join(ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", aliceWs)!.fs_path, "workspace", "go")
  const sibling = run(ctx, addCheck(ctx, aliceWs, { check_command: "while [ ! -e go ]; do sleep 0.05; done; echo finished" }))
  await until(running(ctx, aliceWs), "the sibling check to start")
  ctx.db.tx(() => ctx.db.run("UPDATE schedules SET enabled = 0, revision = revision + 1 WHERE id = ?", credentialed.id))
  await until(() => ctx.runtime.checkVms.get(aliceWs)?.state === "draining", "the sandbox to drain")

  expect(await run(ctx, addCheck(ctx, aliceWs))).toMatchObject({ outcome: "skipped_vm_busy" })
  const manual = run(ctx, addCheck(ctx, aliceWs, { check_command: "echo fresh" }), { manual: true })
  writeFileSync(marker, "")
  expect(await sibling).toMatchObject({ outcome: "ok", output: "finished\n" })
  expect(await manual).toMatchObject({ outcome: "ok", output: "fresh\n" })
  expect(booted.map((vm) => vm.destroyed)).toEqual([true, false])
})

test("when every check sandbox is taken, an idle one is recycled and a busy pool skips scheduled checks", async () => {
  const { ctx, alice, aliceWs, teamWs } = world()
  ctx.config.vm.max_check = 1
  const booted = fakeCheckVms(ctx)
  await run(ctx, addCheck(ctx, aliceWs))
  expect(await run(ctx, addCheck(ctx, teamWs))).toMatchObject({ outcome: "ok" })
  expect(booted.map((vm) => [vm.spec.share, vm.destroyed])).toEqual([
    [expect.stringContaining(aliceWs), true],
    [expect.stringContaining(teamWs), false],
  ])

  const busy = run(ctx, addCheck(ctx, teamWs, { check_command: "sleep 30" }))
  await until(running(ctx, teamWs), "the check to start")
  expect(await run(ctx, addCheck(ctx, aliceWs))).toMatchObject({ outcome: "skipped_vm_busy" })
  await expect(run(ctx, addCheck(ctx, aliceWs), { manual: true })).rejects.toMatchObject({ status: 503, code: "check_pool_full" })
  await stopCheckVm(ctx, alice, teamWs)
  await busy
})

test("over quota or low on disk, scheduled checks are skipped with one quota notice and manual checks get 507", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const fsPath = ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", aliceWs)!.fs_path
  ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", aliceWs)
  writeFileSync(join(fsPath, "workspace", "big"), Buffer.alloc(2 * 1024 * 1024))
  const schedule = addCheck(ctx, aliceWs)
  const quotaNotices = () => notificationsOf(ctx, alice.id).filter((n) => n.event_type === "quota_exceeded").length

  expect(await run(ctx, schedule)).toMatchObject({ outcome: "skipped_quota" })
  expect(await run(ctx, schedule)).toMatchObject({ outcome: "skipped_quota" })
  expect(quotaNotices()).toBe(1)
  await expect(run(ctx, schedule, { manual: true })).rejects.toMatchObject({ status: 507, code: "quota_exceeded" })

  ctx.db.run("UPDATE workspaces SET quota_mb = 1024 WHERE id = ?", aliceWs)
  ctx.runtime.usage.clear()
  ctx.config.workspaces.min_free_disk_mb = 1e9
  expect(await run(ctx, schedule)).toMatchObject({ outcome: "skipped_disk_low" })
  await expect(run(ctx, schedule, { manual: true })).rejects.toMatchObject({ status: 507, code: "host_disk_low" })
  expect(booted.length).toBe(0)

  ctx.config.workspaces.min_free_disk_mb = 0
  const pending = run(ctx, addCheck(ctx, aliceWs, { check_command: "sleep 30" }))
  await until(running(ctx, aliceWs), "the check to start")
  ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", aliceWs)
  ctx.runtime.usage.clear()
  await enforceDisk(ctx)
  expect(await pending).toMatchObject({ outcome: "skipped_quota" })
  expect(booted[0]!.destroyed).toBe(true)
})

test("clearing the cache waits for the idle sandbox to stop, holds checks meanwhile and refuses while a check runs", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const pending = run(ctx, addCheck(ctx, aliceWs, { check_command: "sleep 30" }))
  await until(running(ctx, aliceWs), "the check to start")
  await expect(clearCache(ctx, alice, aliceWs)).rejects.toThrow(/A check is running in this workspace/)
  await stopCheckVm(ctx, alice, aliceWs)
  await pending

  await run(ctx, addCheck(ctx, aliceWs))
  let release = () => {}
  const held = whileClearingCache(ctx, aliceWs, () => new Promise<void>((resolve) => (release = resolve)))
  await until(() => booted[1]?.destroyed === true, "the idle sandbox to stop")
  expect(await run(ctx, addCheck(ctx, aliceWs))).toMatchObject({ outcome: "skipped_vm_busy" })
  await expect(run(ctx, addCheck(ctx, aliceWs), { manual: true })).rejects.toMatchObject({ status: 409, code: "clearing_cache" })
  await expect(clearCache(ctx, alice, aliceWs)).rejects.toThrow(/already being cleared/)
  release()
  await held
  expect(await run(ctx, addCheck(ctx, aliceWs))).toMatchObject({ outcome: "ok" })
  await clearCache(ctx, alice, aliceWs)
  expect(booted.map((vm) => vm.destroyed)).toEqual([true, true, true])
})

test("a dry run with credentials uses its own secrets folder, removes it and recycles the sandbox", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api"))
  const schedule = addCheck(ctx, aliceWs, { enabled: 0, check_command: 'test -n "$TOKEN"', check_credential_ids: JSON.stringify([token]) })
  expect(await run(ctx, schedule, { manual: true, ephemeral: true })).toMatchObject({ outcome: "ok" })
  await until(() => booted[0]!.destroyed, "the sandbox to be recycled")
  expect(existsSync(join(booted[0]!.secretsDir, "check")) ? readdirSync(join(booted[0]!.secretsDir, "check")) : []).toEqual([])
})

test("a check whose workspace lost its owner does not start a sandbox", async () => {
  const { ctx, alice, aliceWs } = world()
  const booted = fakeCheckVms(ctx)
  ctx.db.run("UPDATE users SET disabled = 1 WHERE id = ?", alice.id)
  expect(await run(ctx, addCheck(ctx, aliceWs))).toMatchObject({
    outcome: "check_error",
    error: "The workspace owner's account was disabled, so its checks can't run.",
  })
  await expect(run(ctx, addCheck(ctx, aliceWs), { manual: true })).rejects.toBeInstanceOf(ApiError)
  expect(booted.length).toBe(0)
})
