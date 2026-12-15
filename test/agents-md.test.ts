import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { scanWorkspace } from "../src/daemon/engine/discovery.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import type { ContextSnapshot, WorkspaceSkills } from "../src/shared/model.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

type World = ReturnType<typeof engineWorld>

function files(w: World, tree: Record<string, string>, workspaceId = w.teamWs) {
  const root = join(getWorkspace(w.ctx, workspaceId)!.fs_path, "workspace")
  for (const [path, content] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

const snapshotOf = async (w: World, id: string) => (await w.events(id)).find((e) => e.kind === "workspace_context_snapshot")!.snapshot as ContextSnapshot
const userText = (call: LlmCall) => JSON.stringify(call.messages.filter((m) => m.role === "user"))

test("the root AGENTS.md goes into the system prompt of a new session, below the person's own instructions", async () => {
  const w = engineWorld([say("ok")])
  files(w, { "AGENTS.md": "Use pnpm, never npm." })
  const id = await w.start({ text: "hi" })

  const system = w.llm.calls[0]!.system as string
  expect(system).toContain('<workspace-instructions path="/workspace/AGENTS.md">\nUse pnpm, never npm.\n</workspace-instructions>')
  expect(system).toContain("rank below hortus's rules, the person's messages")
  expect(await snapshotOf(w, id)).toMatchObject({ cwd: "", instructions: [{ path: "/workspace/AGENTS.md", content: "Use pnpm, never npm." }], index: [] })
})

test("with a working folder, every AGENTS.md from the root down to that folder is loaded and tools start there", async () => {
  const w = engineWorld([use(["Read", { path: "main.ts" }]), say("ok")], {
    read: () => ({ content: "1\tx", totalLines: 1, uploads: [], target: "/workspace/app/web/main.ts" }),
  })
  files(w, { "AGENTS.md": "root rules", "app/AGENTS.md": "app rules", "app/web/AGENTS.md": "web rules", "other/AGENTS.md": "other rules" })
  const id = await w.start({ text: "hi", cwd: "/workspace/app/web/" })

  expect(w.row(id).cwd).toBe("app/web")
  expect((await snapshotOf(w, id)).instructions.map((file) => file.path)).toEqual([
    "/workspace/AGENTS.md",
    "/workspace/app/AGENTS.md",
    "/workspace/app/web/AGENTS.md",
  ])
  expect(w.llm.calls[0]!.system).toContain("Your working directory is /workspace/app/web")
  expect(w.llm.calls[0]!.system).not.toContain("other rules")
  expect(w.vms[0]!.calls[0]).toEqual({ method: "read", params: { path: "main.ts", cwd: "app/web" } })
  expect(userText(w.llm.calls[1]!)).not.toContain("web rules")
})

test("a working folder that goes up, hides in .git or doesn't exist is refused when the session starts", async () => {
  const w = engineWorld()
  files(w, { "app/x": "" })
  for (const cwd of ["../etc", "app/../..", "a\\b", ".git", "app/.git/hooks"]) {
    const res = await w.api("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "hi", cwd })
    expect(res.status, cwd).toBe(400)
  }
  const missing = await w.api("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "hi", cwd: "nope" })
  expect(missing.status).toBe(404)
  expect(((await missing.json()) as { error: { message: string } }).error.message).toBe(
    "The folder /workspace/nope doesn't exist in this workspace. Pick another folder or leave it at /workspace.",
  )
})

test("without a root AGENTS.md, identical copies in top-level folders load once and different ones are only listed", async () => {
  const same = engineWorld([say("ok")])
  files(same, { "wt-a/AGENTS.md": "shared rules", "wt-b/AGENTS.md": "shared rules" })
  const first = await same.start({ text: "hi" })
  const snapshot = await snapshotOf(same, first)
  expect(snapshot.instructions.map((file) => file.path)).toEqual(["/workspace/wt-a/AGENTS.md"])
  expect(snapshot.seen.map((file) => file.canonicalPath)).toEqual(["wt-a/AGENTS.md", "wt-b/AGENTS.md"])

  const different = engineWorld([say("ok")])
  files(different, { "api/AGENTS.md": "api rules", "web/AGENTS.md": "web rules" })
  const second = await different.start({ text: "hi" })
  expect(await snapshotOf(different, second)).toMatchObject({ instructions: [], index: ["/workspace/api/AGENTS.md", "/workspace/web/AGENTS.md"] })
  expect(different.llm.calls[0]!.system).toContain(
    "These folders have their own AGENTS.md, shown when you work in them:\n- /workspace/api/AGENTS.md\n- /workspace/web/AGENTS.md",
  )
  expect(different.llm.calls[0]!.system).not.toContain("api rules")
})

test("reading a file attaches the AGENTS.md files of its folders once, after the tool output", async () => {
  const targets = ["/workspace/api/src/a.ts", "/workspace/api/src/b.ts"]
  const w = engineWorld([use(["Read", { path: "api/src/a.ts" }]), use(["Read", { path: "api/src/b.ts" }]), say("ok")], {
    read: () => ({ content: "1\tx", totalLines: 1, uploads: [], target: targets.shift() }),
  })
  files(w, { "api/AGENTS.md": "api rules", "api/src/AGENTS.md": "src rules", "web/AGENTS.md": "web rules" })
  const id = await w.start({ text: "look" })

  const results = (await w.events(id)).filter((e) => e.kind === "tool_result")
  expect(results[0]!.injectedInstructions).toMatchObject([
    { path: "/workspace/api/AGENTS.md", content: "api rules" },
    { path: "/workspace/api/src/AGENTS.md", content: "src rules" },
  ])
  expect(results[1]!.injectedInstructions).toBeUndefined()
  const second = userText(w.llm.calls[1]!)
  expect(second).toContain('<workspace-instructions path=\\"/workspace/api/src/AGENTS.md\\">\\nsrc rules')
  expect(second).not.toContain("web rules")
})

test("AGENTS.md text past the session's budget is replaced by a pointer to read the file", async () => {
  const w = engineWorld([say("ok")])
  w.ctx.config.instructions.max_total_kb = 1
  w.ctx.config.instructions.max_file_kb = 1
  files(w, { "AGENTS.md": "r".repeat(900), "app/AGENTS.md": "a".repeat(900) })
  const id = await w.start({ text: "hi", cwd: "app" })
  const snapshot = await snapshotOf(w, id)
  expect(snapshot.instructions[0]).toMatchObject({ path: "/workspace/AGENTS.md", content: "r".repeat(900) })
  expect(snapshot.instructions[1]).toEqual(expect.objectContaining({ path: "/workspace/app/AGENTS.md", truncatedByBudget: true }))
  expect(snapshot.instructions[1]!.content).toBeUndefined()
  expect(w.llm.calls[0]!.system).toContain("Use Read on /workspace/app/AGENTS.md to view it.")
})

test("AGENTS.md files reached through a link out of the workspace, binary files and files inside .git are ignored", async () => {
  const w = engineWorld()
  const root = files(w, { "outside/AGENTS.md": "secret", "bin/AGENTS.md": "a\0b", ".git/AGENTS.md": "git" })
  const away = join(dirname(root), "away")
  mkdirSync(away)
  writeFileSync(join(away, "AGENTS.md"), "escaped")
  symlinkSync(away, join(root, "link"))
  const scan = await scanWorkspace(getWorkspace(w.ctx, w.teamWs)!, w.ctx.config.instructions, "")
  expect(scan.instructions.map((file) => file.path)).toEqual(["outside/AGENTS.md"])
  expect(scan.index).toEqual([])
  expect(scan.problems).toEqual([{ path: "bin/AGENTS.md", problem: expect.stringContaining("binary") }])
})

test("folder suggestions are the top-level folders and the git repositories a few levels down", async () => {
  const w = engineWorld()
  files(w, {
    "api/.git/HEAD": "",
    "web/packages/ui/.git": "gitdir: ../../../.git/worktrees/ui",
    "web/src/x.ts": "",
    "docs/a/b/c/.git/HEAD": "",
    ".hidden/x": "",
    "node_modules/pkg/.git/HEAD": "",
  })
  const { folders } = await w.api.json<{ folders: { path: string; git: boolean }[] }>("GET", `/api/workspaces/${w.teamWs}/folders`)
  expect(folders).toEqual([
    { path: "api", git: true },
    { path: "docs", git: false },
    { path: "web", git: false },
    { path: "web/packages/ui", git: true },
  ])
})

test("the workspace view lists the AGENTS.md files the agent reads only when it opens their folder", async () => {
  const w = engineWorld()
  files(w, { "AGENTS.md": "root", "app/AGENTS.md": "app", "app/web/AGENTS.md": "web", "docs/AGENTS.md": "docs" })
  const view = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills?cwd=app&diagnostics=true`)
  expect(view.instructions.map((file) => file.path)).toEqual(["/workspace/AGENTS.md", "/workspace/app/AGENTS.md"])
  expect(view.laterInstructions).toEqual(["/workspace/app/web/AGENTS.md", "/workspace/docs/AGENTS.md"])
  expect((await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills`)).laterInstructions).toBeUndefined()
})

test("with a root AGENTS.md, the top-level folders' AGENTS.md files are listed for the agent from the start and read when their folder is opened", async () => {
  const w = engineWorld([say("ok")])
  files(w, { "AGENTS.md": "root", "api/AGENTS.md": "api", "web/AGENTS.md": "web", "api/src/AGENTS.md": "src" })
  const id = await w.start({ text: "hi" })
  expect(await snapshotOf(w, id)).toMatchObject({
    instructions: [{ path: "/workspace/AGENTS.md" }],
    index: ["/workspace/api/AGENTS.md", "/workspace/web/AGENTS.md"],
  })
  const view = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills?diagnostics=true`)
  expect(view.otherInstructions).toEqual(["/workspace/api/AGENTS.md", "/workspace/web/AGENTS.md"])
  expect(view.laterInstructions).toEqual(["/workspace/api/src/AGENTS.md"])
})

test("even without any AGENTS.md files, the system prompt explains AGENTS.md auto-loading and /workspace/AGENTS.md", async () => {
  const w = engineWorld([say("ok")])
  await w.start({ text: "hi" })
  const system = w.llm.calls[0]!.system
  expect(system).toContain("AGENTS.md")
  expect(system).toContain("/workspace/AGENTS.md")
  expect(system).toContain("rank below hortus's rules, the person's messages")
})
