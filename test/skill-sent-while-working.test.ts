import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import type { LlmReply } from "../src/daemon/llm/index.ts"
import { client } from "./client.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("a /skill message sent while the agent works starts the skill when it is delivered, or says why it could not", async () => {
  let release: (reply: LlmReply) => void = () => {}
  const first = new Promise<LlmReply>((resolve) => (release = resolve))
  const w = engineWorld([() => first, say("Done.")])
  const dir = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace", ".agents/skills/review")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), "Review $ARGUMENTS carefully.")
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "first" })
  await expect.poll(() => w.llm.calls.length).toBe(1)

  const res = await client(w.ctx, w.alice)("POST", `/api/sessions/${id}/messages`, { text: "/review src/a.ts" })
  release(say("Working on it."))
  await w.idle()

  expect(res.status).toBe(200)
  const events = await w.events(id)
  expect(events.map((e) => e.kind).slice(-3)).toEqual(["user_msg", "skill_invocation", "assistant_msg"])
  expect(events.at(-2)!.skill).toMatchObject({ handle: "review", bodyMd: "Review src/a.ts carefully." })
  expect(JSON.stringify(w.llm.calls.at(-1)!.messages.at(-1))).toContain("Review src/a.ts carefully.")

  writeFileSync(join(dir, "SKILL.md"), "---\nname: [broken\n---\nx")
  const second = new Promise<LlmReply>((resolve) => (release = resolve))
  w.llm.script.push(() => second, say("Fine."))
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "go on" })
  await expect.poll(() => w.llm.calls.length).toBe(3)
  await client(w.ctx, w.alice).json("POST", `/api/sessions/${id}/messages`, { text: "/review again" })
  release(say("Still working."))
  await w.idle()
  const notices = (await w.events(id)).filter((e) => e.kind === "system_notice").map((e) => e.text as string)
  expect(notices).toHaveLength(1)
  expect(notices[0]).toMatch(/^No skill was started, so the agent got this message as plain text\. The skill \/review can't be used\. /)
  expect(notices[0]).not.toMatch(/Remove the \/|try again/)
})
