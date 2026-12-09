import { expect, test } from "vitest"

import { removeGroupMember } from "../src/daemon/core/groups.ts"
import { settled } from "../src/daemon/engine/run.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const isChild = (call: LlmCall) => !!call.cacheKey?.startsWith("hortus:subagent:")

test("removing a member from the group stops the background subagents working for them in a waiting session", async () => {
  let release = () => {}
  const child = [new Promise<LlmReply>((resolve) => (release = () => resolve(use(["Bash", { command: "git push --force" }])))), say("Pushed.")]
  const parent = [use(["subagent", { tasks: [{ description: "Push", prompt: "Push the branch" }], background: true }]), say("Started.")]
  const bash: string[] = []
  const w = engineWorld([], {
    bash: (params) => {
      bash.push(params.command)
      return { exitCode: 0, signal: null, timedOut: false, output: "", omittedBytes: 0 }
    },
  })
  w.llm.script.push(...Array.from({ length: 20 }, () => (call: LlmCall) => (isChild(call) ? child.shift()! : (parent.shift() ?? say("ok")))))
  const id = await w.start({ text: "push it", entryMode: "direct_execution" }, w.bob)
  expect(w.row(id).status).toBe("waiting")
  expect(w.ctx.runtime.activeSubagents(id, true)).toBe(1)

  removeGroupMember(w.ctx, w.root, w.team, w.bob.id)
  release()
  await expect.poll(() => w.ctx.runtime.activeSubagents(id)).toBe(0)
  await settled(w.ctx)

  expect(bash).toEqual([])
  expect(w.ctx.db.get<{ status: string }>("SELECT status FROM subagent_runs")!.status).not.toBe("completed")
})
