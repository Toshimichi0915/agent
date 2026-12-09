import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { createSkill } from "../src/daemon/core/library.ts"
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

test("skills in top-level folders called personal or workspace are left out unless that folder is the working folder", async () => {
  const w = engineWorld()
  createSkill(w.ctx, w.alice, { name: "deploy", description: "mine", bodyMd: "Mine.", disableModelInvocation: false, userInvocable: true, argumentHint: "" })
  files(w, {
    ".agents/skills/deploy/SKILL.md": "Root deploy.",
    "personal/.agents/skills/deploy/SKILL.md": "Deploy from the personal folder.",
    "workspace/.agents/skills/deploy/SKILL.md": "Deploy from the workspace folder.",
  })
  const { skills, problems } = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills?diagnostics=true`)
  expect(skills.map((skill) => [skill.handle, skill.path])).toEqual([
    ["personal:deploy", null],
    ["workspace:deploy", "/workspace/.agents/skills/deploy/SKILL.md"],
  ])
  expect(problems!.map((problem) => problem.path)).toEqual(["/workspace/personal", "/workspace/workspace"])
  const inFolder = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills?cwd=workspace`)
  expect(inFolder.skills.map((skill) => [skill.handle, skill.path])).toEqual([
    ["personal:deploy", null],
    ["workspace:deploy", "/workspace/workspace/.agents/skills/deploy/SKILL.md"],
  ])
})
