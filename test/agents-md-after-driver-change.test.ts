import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { client } from "./client.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

test("an AGENTS.md already attached in this phase is not attached again after someone else takes over the session", async () => {
  const targets = ["/workspace/api/src/a.ts", "/workspace/api/src/b.ts"]
  const w = engineWorld([use(["Read", { path: "api/src/a.ts" }]), say("read a"), use(["Read", { path: "api/src/b.ts" }]), say("read b")], {
    read: () => ({ content: "1\tx", totalLines: 1, uploads: [], target: targets.shift() }),
  })
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  mkdirSync(dirname(join(root, "api/src/AGENTS.md")), { recursive: true })
  writeFileSync(join(root, "api/src/AGENTS.md"), "api rules")
  const id = await w.start({ text: "look at a" })
  await client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/messages`, { text: "now look at b" })
  await w.idle()

  const results = (await w.events(id)).filter((e) => e.kind === "tool_result")
  expect(results).toHaveLength(2)
  expect(results[0]!.injectedInstructions).toMatchObject([{ path: "/workspace/api/src/AGENTS.md" }])
  expect(results[1]!.injectedInstructions).toBeUndefined()
  const history = JSON.stringify(w.llm.calls.at(-1)!.messages)
  expect(history.split("api rules").length - 1).toBe(1)
})
