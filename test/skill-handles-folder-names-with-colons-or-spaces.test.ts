import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import type { WorkspaceSkills } from "../src/shared/model.ts"
import { engineWorld } from "./engine-helpers.ts"

type World = ReturnType<typeof engineWorld>

function files(w: World, tree: Record<string, string>) {
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  for (const [path, content] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

test("a skill in a top-level folder whose name has a colon can be started with the handle the Console offers for it", async () => {
  const w = engineWorld()
  files(w, {
    ".agents/skills/review/SKILL.md": "Root review.",
    "web:v2/.agents/skills/review/SKILL.md": "Review the v2 site.",
  })
  const { skills } = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills`)
  const offered = skills.find((skill) => skill.path === "/workspace/web:v2/.agents/skills/review/SKILL.md")!
  const id = await w.start({ text: `/${offered.handle} the header` })
  await w.idle()
  const invoked = (await w.events(id)).find((event) => event.kind === "skill_invocation")
  expect(invoked?.skill).toMatchObject({ path: "/workspace/web:v2/.agents/skills/review/SKILL.md", args: "the header" })
})

test("every skill the Console offers has a handle that can be typed as one word", async () => {
  const w = engineWorld()
  files(w, {
    ".agents/skills/review/SKILL.md": "Root review.",
    "my app/.agents/skills/review/SKILL.md": "Review my app.",
  })
  const { skills } = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills`)
  for (const skill of skills.filter((s) => s.userInvocable)) expect(skill.handle).toMatch(/^\S+$/)
})
