import { closeSync, constants } from "node:fs"
import { join } from "node:path"

import type { ExecMethods } from "../../shared/exec.ts"
import type { Ctx } from "../context.ts"
import type { UserRow } from "../db/rows.ts"
import { ApiError, invalid, notFound } from "../errors.ts"
import { openBeneath, validParts } from "../fs-safe.ts"
import type { InspectSlot } from "../runtime.ts"
import { accessibleWorkspace } from "./acl.ts"

const CALL_TIMEOUT_MS = 30_000

function requireFolder(root: string, parts: string[], shown: string): void {
  try {
    closeSync(openBeneath(root, parts, constants.O_RDONLY | constants.O_DIRECTORY))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") throw notFound(`The folder ${shown}`)
    if (code === "ENOTDIR" || code === "ELOOP") throw invalid(`${shown} is not a folder.`)
    if (code === "EACCES") throw new ApiError(403, "unreadable", `File permissions don't let hortus open ${shown}.`)
    throw error
  }
}

export async function gitInspect(
  ctx: Ctx,
  actor: UserRow,
  workspaceId: string,
  repo: string,
  kind: "status" | "diff",
): Promise<ExecMethods["git_inspect"]["result"]> {
  const w = accessibleWorkspace(ctx, actor, workspaceId)
  const repoParts = repo === "." ? [] : validParts(repo)
  if (!repoParts || repo.startsWith("/") || repoParts.includes(".git")) throw invalid("repo must be a relative path inside the workspace.")
  requireFolder(join(w.fs_path, "workspace"), repoParts, repo)
  const { runtime, config } = ctx

  let slot = runtime.inspectVms.get(w.id)
  if (!slot) {
    while (runtime.inspectVms.size >= config.vm.max_inspect) {
      const idle = [...runtime.inspectVms.entries()].filter(([, other]) => other.busy === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]
      if (!idle) throw new ApiError(503, "inspect_busy", "Too many repositories are being read right now. Try again in a moment.")
      runtime.destroyInspectVm(idle[0])
    }
    const created: InspectSlot = {
      vm: ctx.bootVm({ kind: "inspect", share: join(w.fs_path, "workspace") }),
      booted: null,
      lastUsed: Date.now(),
      busy: 0,
      timer: null,
    }
    runtime.inspectVms.set(w.id, (slot = created))
    const drop = () => runtime.inspectVms.get(w.id) === created && runtime.destroyInspectVm(w.id)
    created.vm.then((vm) => {
      created.booted = vm
      void vm.exited.then(drop)
    }, drop)
  }
  slot.lastUsed = Date.now()
  if (slot.timer) clearTimeout(slot.timer)
  slot.timer = null

  slot.busy++
  try {
    const vm = await slot.vm
    return await vm.exec.call("git_inspect", { repo: repoParts.join("/") || ".", kind }, AbortSignal.timeout(CALL_TIMEOUT_MS))
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(502, "inspect_failed", `Couldn't read the repository: ${(error as Error).message}`)
  } finally {
    if (--slot.busy === 0 && runtime.inspectVms.get(w.id) === slot)
      slot.timer = setTimeout(() => runtime.destroyInspectVm(w.id), config.vm.inspect_idle_timeout_s * 1000).unref()
  }
}
