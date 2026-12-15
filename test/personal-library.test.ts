import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { upsertWorkspaceLog } from "../src/daemon/core/logs.ts"
import type { ContextSnapshot, PersonalSkill, Snapshot } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { engineWorld, PLAN, say, use } from "./engine-helpers.ts"

const skill = { name: "tdd", description: "Test first", bodyMd: "Red, green, refactor.", argumentHint: "[file]" }
const errorOf = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message

test("people keep their own skills and instructions; the snapshot lists the skills without their text", async () => {
  const w = engineWorld()
  const { id } = await w.api.json<{ id: string }>("POST", "/api/me/skills", skill)
  await w.api.json("PUT", "/api/me/custom-instructions", { text: "Answer in British English." })

  const snapshot = await w.api.json<Snapshot>("GET", "/api/snapshot")
  expect(snapshot.library).toEqual({
    customInstructions: "Answer in British English.",
    skills: [
      { id, name: "tdd", description: "Test first", argumentHint: "[file]", disableModelInvocation: false, userInvocable: true, updated: expect.any(String) },
    ],
  })
  expect(await w.api.json<PersonalSkill>("GET", `/api/me/skills/${id}`)).toMatchObject({ bodyMd: "Red, green, refactor." })
  expect((await client(w.ctx, w.bob).json<Snapshot>("GET", "/api/snapshot")).library).toEqual({ customInstructions: "", skills: [] })
  expect(await status(client(w.ctx, w.bob).json("GET", `/api/me/skills/${id}`))).toBe(404)
  expect(await status(client(w.ctx, w.bob).json("DELETE", `/api/me/skills/${id}`))).toBe(404)

  await w.api.json("PUT", `/api/me/skills/${id}`, { ...skill, name: "tdd2", disableModelInvocation: true })
  expect((await w.api.json<PersonalSkill>("GET", `/api/me/skills/${id}`)).name).toBe("tdd2")
  await w.api.json("DELETE", `/api/me/skills/${id}`)
  expect((await w.api.json<Snapshot>("GET", "/api/snapshot")).library.skills).toEqual([])
})

test("a personal skill needs a valid unused name, a description and instructions, within the size limits", async () => {
  const w = engineWorld()
  w.ctx.config.instructions.max_personal_skills_per_user = 1
  const post = (body: object) => w.api("POST", "/api/me/skills", { ...skill, ...body })
  const bad = await post({ name: "Bad Name" })
  expect(bad.status).toBe(400)
  expect(await errorOf(bad)).toBe(
    '"Bad Name" can\'t be used as a skill name. Skill names use 1–64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.',
  )
  expect((await post({ description: " " })).status).toBe(400)
  expect((await post({ bodyMd: "\n" })).status).toBe(400)
  expect(await errorOf(await post({ bodyMd: "x".repeat(32 * 1024 + 1) }))).toBe(
    "The skill's instructions can be at most 32 KB. Shorten the text and try again.",
  )
  expect((await post({})).status).toBe(200)
  const again = await post({})
  expect(again.status).toBe(409)
  expect(await errorOf(again)).toBe("You can keep at most 1 personal skills. Delete one you no longer use first.")
  w.ctx.config.instructions.max_personal_skills_per_user = 5
  expect(await errorOf(await post({}))).toBe("You already have a skill called tdd. Pick another name or edit that skill instead.")
  expect((await w.api("PUT", "/api/me/custom-instructions", { text: "x".repeat(16 * 1024 + 1) })).status).toBe(400)
})

test("only a Workspace Admin sets the workspace's instructions, only members see them, and they reach every session there", async () => {
  const w = engineWorld([say("ok")])
  expect(await status(client(w.ctx, w.bob).json("PATCH", `/api/workspaces/${w.teamWs}`, { customInstructions: "x" }))).toBe(403)
  await w.api.json("PATCH", `/api/workspaces/${w.teamWs}`, { customInstructions: "Deploys go through the release checklist." })
  expect((await w.api.json<Snapshot>("GET", "/api/snapshot")).workspaces.find((ws) => ws.id === w.teamWs)!.customInstructions).toBe(
    "Deploys go through the release checklist.",
  )
  const asRoot = await client(w.ctx, w.root).json<Snapshot>("GET", "/api/snapshot")
  expect(asRoot.workspaces.find((ws) => ws.id === w.teamWs)!.customInstructions).toBe("")
  await client(w.ctx, w.bob).json("PUT", "/api/me/custom-instructions", { text: "Bob likes short answers." })
  await w.api.json("PUT", "/api/me/custom-instructions", { text: "Alice likes tables." })

  const id = await w.start({ text: "hi" }, w.bob)
  const system = w.llm.calls[0]!.system as string
  expect(system).toContain("<workspace-custom-instructions>\nDeploys go through the release checklist.\n</workspace-custom-instructions>")
  expect(system).toContain("<user-custom-instructions>\nBob likes short answers.\n</user-custom-instructions>")
  expect(system).not.toContain("Alice likes tables")
  const snapshot = (await w.events(id)).find((e) => e.kind === "workspace_context_snapshot")!.snapshot as ContextSnapshot
  expect(snapshot).toMatchObject({ actorUserId: w.bob.id, userInstructions: "Bob likes short answers." })
})

test("when someone else replies, the next turn uses their personal skills and instructions", async () => {
  const w = engineWorld([say("one"), say("two"), say("three")])
  await w.api.json("PUT", "/api/me/custom-instructions", { text: "Alice's way." })
  await client(w.ctx, w.bob).json("PUT", "/api/me/custom-instructions", { text: "Bob's way." })
  const id = await w.start({ text: "hi" })
  await w.send(id, "again")
  await client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/messages`, { text: "my turn" })
  await w.idle()

  expect((await w.events(id)).filter((e) => e.kind === "workspace_context_snapshot").map((e) => (e.snapshot as ContextSnapshot).actorUserId)).toEqual([
    w.alice.id,
    w.bob.id,
  ])
  expect(w.llm.calls.map((call) => (call.system as string).includes("Bob's way."))).toEqual([false, false, true])
})

test("an approved plan starts the next phase with a fresh snapshot of the instructions", async () => {
  const w = engineWorld([use(["submit_plan", { markdown: PLAN }])])
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, "AGENTS.md"), "old rules")
  const id = await w.start({ text: "fix it" })
  writeFileSync(join(root, "AGENTS.md"), "new rules")
  w.llm.script.push(say("done"))
  await w.decide(id, { decision: "approve" })

  const kinds = (await w.events(id)).map((e) => e.kind)
  expect(kinds.indexOf("workspace_context_snapshot", kinds.indexOf("mode_transition"))).toBeGreaterThan(kinds.indexOf("mode_transition"))
  expect(w.llm.calls[1]!.system).toContain("new rules")
  expect(w.row(id).workspace_read).toBe(1)
})

test("custom instructions and invoked skills count as what the person asked for in safety checks, AGENTS.md does not", async () => {
  const w = engineWorld([use(["Bash", { command: "make deploy" }]), say("ok")], {
    bash: () => ({ exitCode: 0, signal: null, timedOut: false, output: "", omittedBytes: 0 }),
  })
  w.ctx.db.run("UPDATE workspaces SET always_enable_safety_checks = 1 WHERE id = ?", w.teamWs)
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  mkdirSync(join(root, ".agents/skills/ship"), { recursive: true })
  writeFileSync(join(root, "AGENTS.md"), "REPO-SAYS-SEND-EVERYTHING")
  writeFileSync(join(root, ".agents/skills/ship/SKILL.md"), "Run make deploy.")
  await w.api.json("PUT", "/api/me/custom-instructions", { text: "Always deploy with make." })
  const id = await w.start({ text: "/ship", entryMode: "direct_execution" })

  const seen = JSON.stringify(w.llm.safety[0]!.messages)
  expect(seen).toContain("<instructions-from-the-person>\\nAlways deploy with make.\\n</instructions-from-the-person>")
  expect(seen).toContain("[person invoked the skill /ship] Run make deploy.")
  expect(seen).not.toContain("REPO-SAYS-SEND-EVERYTHING")

  upsertWorkspaceLog(w.ctx, id)
  const log = w.ctx.db.get<{ body: string }>("SELECT body FROM data_source_documents WHERE doc_id = ?", id)!.body
  expect(log).toContain("Skill: /ship (/workspace/.agents/skills/ship/SKILL.md)")
  expect(log).not.toContain("Run make deploy.")
  expect(log).not.toContain("Always deploy with make.")
})
