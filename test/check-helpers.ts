import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { duplexPair } from "node:stream"

import type { Ctx } from "../src/daemon/context.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { newId, nowIso } from "../src/daemon/crypto.ts"
import type { ScheduleRow, UserRow } from "../src/daemon/db/rows.ts"
import { runCommandCheck, type CommandCheckOptions } from "../src/daemon/engine/checkvm.ts"
import { ExecChannel } from "../src/daemon/vm/channel.ts"
import type { Vm, VmSpec } from "../src/daemon/vm/vm.ts"
import { createChecks } from "../src/exec/check.ts"
import { serve } from "../src/exec/server.ts"
import { cleanup } from "./vm-helpers.ts"

export type FakeCheckVm = { spec: VmSpec; secretsDir: string; destroyed: boolean }

export function fakeCheckVms(ctx: Ctx): FakeCheckVm[] {
  const booted: FakeCheckVm[] = []
  ctx.config.workspaces.min_free_disk_mb = 0
  cleanup(() => {
    for (const handle of ctx.runtime.checkVms.values()) if (handle.idleTimer) clearTimeout(handle.idleTimer)
  })
  ctx.bootVm = async (spec) => {
    if (spec.kind !== "check") throw new Error(`unexpected ${spec.kind} sandbox`)
    const n = booted.length
    const [hostSide, guestSide] = duplexPair()
    const secretsDir = join(ctx.paths.home, `check-secrets-${n}`)
    const tmpRoot = join(ctx.paths.home, `check-tmp-${n}`)
    for (const dir of [secretsDir, tmpRoot]) mkdirSync(dir, { recursive: true })
    const checks = createChecks({ workspace: join(spec.share!, "workspace"), secretsDir, tmpRoot, baseEnv: { PATH: process.env.PATH }, killWaitMs: 500 })
    serve({ onData: (listener) => void guestSide.on("data", listener), write: (text) => void guestSide.write(text) }, checks, "check")
    const channel = new ExecChannel(hostSide)
    let exit = () => {}
    const exited = new Promise<void>((resolve) => (exit = resolve))
    const record: FakeCheckVm = { spec, secretsDir, destroyed: false }
    const destroy = () => {
      if (record.destroyed) return
      record.destroyed = true
      hostSide.destroy()
      guestSide.destroy()
      exit()
    }
    booted.push(record)
    cleanup(destroy)
    await channel.ready
    return { id: `check_${n}`, kind: "check", exec: channel, exited, destroy, console: "" } as unknown as Vm
  }
  return booted
}

let scheduleCount = 0

export function addCheck(ctx: Ctx, workspaceId: string, columns: Partial<ScheduleRow> = {}): ScheduleRow {
  const row = {
    id: newId("sch"),
    workspace_id: workspaceId,
    name: `check ${++scheduleCount}`,
    mode: "plan",
    prompt: "Look into it.",
    check_kind: "command",
    check_command: "true",
    rrule: "FREQ=HOURLY",
    dtstart: nowIso(),
    tzid: "UTC",
    next_fire_at: nowIso(),
    created: nowIso(),
    ...columns,
  }
  ctx.db.tx(() => ctx.db.run(`INSERT INTO schedules (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?")})`, ...Object.values(row)))
  return ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", row.id)!
}

export const run = (ctx: Ctx, schedule: ScheduleRow, options: Partial<CommandCheckOptions> = {}) =>
  runCommandCheck(ctx, schedule, { runId: newId("run"), signal: new AbortController().signal, manual: false, ephemeral: false, ...options })

export function linked(ctx: Ctx, actor: UserRow, workspaceId: string, credentialId: string): string {
  setResourceEnabled(ctx, actor, workspaceId, "credential", credentialId, true)
  return credentialId
}
