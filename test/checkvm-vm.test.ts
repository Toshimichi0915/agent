import { existsSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { newId } from "../src/daemon/crypto.ts"
import { destroyCheckVm } from "../src/daemon/engine/checkvm.ts"
import { addCheck, linked, run } from "./check-helpers.ts"
import { envCredential, world } from "./helpers.ts"
import { cleanup, vmContext, vmsUsable } from "./vm-helpers.ts"

test.skipIf(!vmsUsable())(
  "a check sandbox runs checks as the agent user with /workspace and /cache writable, no /uploads and its credentials",
  async () => {
    const { ctx } = vmContext()
    ctx.config.vm.check_scratch_mb = 1024
    const { alice, aliceWs } = world(ctx)
    cleanup(() => destroyCheckVm(ctx, aliceWs, "test"))
    const token = linked(ctx, alice, aliceWs, envCredential(ctx, alice, `user:${alice.id}`, "api"))
    const command = [
      "id -u",
      "touch /workspace/from-check && echo workspace",
      "test -w /cache/xdg && echo cache",
      "grep -q ' /uploads ' /proc/mounts && echo uploads || echo no-uploads",
      'echo "$XDG_CACHE_HOME $TMPDIR $TOKEN"',
      "sleep 60 &",
    ].join("; ")
    const runId = newId("run")
    const result = await run(ctx, addCheck(ctx, aliceWs, { check_command: command, check_credential_ids: JSON.stringify([token]) }), { runId })
    expect(result).toMatchObject({ outcome: "ok", confidentiality: "PRIVATE" })
    expect(result.output.trim().split("\n")).toEqual(["1000", "workspace", "cache", "no-uploads", `/cache/xdg /tmp/hortus-check-${runId} [REDACTED:TOKEN]`])
    const fsPath = ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", aliceWs)!.fs_path
    expect(existsSync(join(fsPath, "workspace", "from-check"))).toBe(true)

    const secondId = newId("run")
    const second = await run(ctx, addCheck(ctx, aliceWs, { check_command: "ls -d /tmp/hortus-check-*; pgrep -x sleep || echo none" }), { runId: secondId })
    expect(second).toMatchObject({ outcome: "ok", output: `/tmp/hortus-check-${secondId}\nnone\n` })
    expect(second.durationMs).toBeLessThan(2000)
  },
  120_000,
)
