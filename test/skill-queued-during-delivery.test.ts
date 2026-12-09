import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test, vi } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import type { LlmReply } from "../src/daemon/llm/index.ts"
import { client } from "./client.ts"
import { engineWorld, say } from "./engine-helpers.ts"

const hook: { during?: () => void } = {}

vi.mock("../src/daemon/engine/discovery.ts", async (original) => {
  const real = await original<typeof import("../src/daemon/engine/discovery.ts")>()
  return {
    ...real,
    scanWorkspace: async (...args: Parameters<typeof real.scanWorkspace>) => {
      const scan = await real.scanWorkspace(...args)
      const during = hook.during
      hook.during = undefined
      during?.()
      return scan
    },
  }
})

test("a /skill message queued while earlier queued messages are being delivered still starts its skill", async () => {
  const { addPendingMessage } = await import("../src/daemon/engine/messages.ts")
  let release: (reply: LlmReply) => void = () => {}
  const first = new Promise<LlmReply>((resolve) => (release = resolve))
  const w = engineWorld([() => first, say("Done.")])
  const dir = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace", ".agents/skills/review")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), "Review $ARGUMENTS carefully.")
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "first" })
  await expect.poll(() => w.llm.calls.length).toBe(1)

  await client(w.ctx, w.alice).json("POST", `/api/sessions/${id}/messages`, { text: "/review a.ts" })
  hook.during = () => addPendingMessage(w.ctx, getSession(w.ctx, id)!, w.alice.id, { text: "/review b.ts", attachmentIds: [] })
  release(say("Working on it."))
  await w.idle()

  const events = await w.events(id)
  const texts = events.filter((e) => e.kind === "user_msg").map((e) => e.text)
  expect(texts).toEqual(["first", "/review a.ts", "/review b.ts"])
  expect(events.filter((e) => e.kind === "skill_invocation").map((e) => (e.skill as { args: string }).args)).toEqual(["a.ts", "b.ts"])
})
