import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import type { SkillInvocation } from "../src/shared/model.ts"
import { engineWorld, say } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

test("a skill invoked with Enter Execution has the credentials chosen there hidden from its text", async () => {
  const w = engineWorld([say("Looks simple.")])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const dir = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace", ".agents/skills/ship")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), "Ship it with token deploy-TOKEN-secret-value.")
  const id = await w.start({ text: "can you ship this?" })

  w.llm.script.push(say("Shipped."))
  await w.api.json("POST", `/api/sessions/${id}/enter-execution`, { text: "/ship", credentialIds: [credential] })
  await w.idle()

  const skill = (await w.events(id)).find((e) => e.kind === "skill_invocation")!.skill as SkillInvocation
  expect(skill.bodyMd).not.toContain("deploy-TOKEN-secret-value")
  expect(JSON.stringify(w.llm.calls.at(-1)!.messages)).not.toContain("deploy-TOKEN-secret-value")
})
