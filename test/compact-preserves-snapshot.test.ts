import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { createSkill } from "../src/daemon/core/library.ts"
import { client } from "./client.ts"
import { engineWorld, say, toolNames } from "./engine-helpers.ts"

test("manual Compact context passes the session's workspace snapshot without leaking another driver's personal instructions or skills", async () => {
  const w = engineWorld([say("done"), say("summary for alice"), say("summary for bob")])
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  writeFileSync(join(root, "AGENTS.md"), "WORKSPACE_CONVENTION_42")
  w.ctx.db.run("UPDATE users SET custom_instructions = ? WHERE id = ?", "ALICE_PRIVATE_PREF", w.alice.id)
  createSkill(w.ctx, w.alice, {
    name: "alice-check",
    description: "Alice personal checklist",
    bodyMd: "Check Alice items.",
    disableModelInvocation: false,
    userInvocable: true,
    argumentHint: "",
  })

  const id = await w.start({ text: "hello" })
  await w.api.json("POST", `/api/sessions/${id}/compact`)
  const aliceCompact = w.llm.calls[1]!
  expect(aliceCompact.system).toContain("WORKSPACE_CONVENTION_42")
  expect(aliceCompact.system).toContain("ALICE_PRIVATE_PREF")
  expect(aliceCompact.system).toContain("alice-check")
  expect(toolNames(aliceCompact)).toContain("personal_skill_read")

  await client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/compact`)
  const bobCompact = w.llm.calls[2]!
  expect(bobCompact.system).toContain("WORKSPACE_CONVENTION_42")
  expect(bobCompact.system).not.toContain("ALICE_PRIVATE_PREF")
  expect(bobCompact.system).not.toContain("alice-check")
  expect(bobCompact.system).not.toContain("personal_skill_read")
  expect(toolNames(bobCompact)).not.toContain("personal_skill_read")
})
