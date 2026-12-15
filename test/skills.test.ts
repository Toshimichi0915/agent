import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { createSkill } from "../src/daemon/core/library.ts"
import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import { shellWords } from "../src/daemon/engine/skills.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import type { ContextSnapshot, SkillInvocation, WorkspaceSkills } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { engineWorld, say, toolNames, use } from "./engine-helpers.ts"

type World = ReturnType<typeof engineWorld>

function files(w: World, tree: Record<string, string>) {
  const root = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace")
  for (const [path, content] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

const skillMd = (front: Record<string, string>, body: string) =>
  `---\n${Object.entries(front)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n---\n${body}`

const personal = (w: World, name: string, body: string, extra: Partial<Parameters<typeof createSkill>[2]> = {}) =>
  createSkill(w.ctx, w.alice, {
    name,
    description: `${name} skill`,
    bodyMd: body,
    disableModelInvocation: false,
    userInvocable: true,
    argumentHint: "",
    ...extra,
  })

const invoked = async (w: World, id: string) => (await w.events(id)).filter((e) => e.kind === "skill_invocation").map((e) => e.skill as SkillInvocation)
const errorOf = async (res: Response) => ((await res.json()) as { error: { message: string; details?: unknown } }).error
const lastUser = (call: LlmCall) => call.messages.at(-1)!

test("a message starting with /name invokes that workspace skill with the rest of the message as its arguments", async () => {
  const w = engineWorld([say("ok")])
  files(w, { ".agents/skills/review/SKILL.md": skillMd({ description: "Review code" }, "Review $ARGUMENTS using ${CLAUDE_SKILL_DIR}/checklist.md") })
  const id = await w.start({ text: "/review src/a.ts carefully" })

  expect(await invoked(w, id)).toEqual([
    {
      source: "workspace",
      name: "review",
      handle: "review",
      path: "/workspace/.agents/skills/review/SKILL.md",
      dir: "/workspace/.agents/skills/review",
      args: "src/a.ts carefully",
      bodyMd: "Review src/a.ts carefully using /workspace/.agents/skills/review/checklist.md",
    },
  ])
  expect((await w.events(id)).map((e) => e.kind).slice(0, 3)).toEqual(["workspace_context_snapshot", "user_msg", "skill_invocation"])
  const message = lastUser(w.llm.calls[0]!)
  expect(w.llm.calls[0]!.messages).toHaveLength(1)
  expect(message.content.map((block) => (block as { text: string }).text)).toEqual([
    "/review src/a.ts carefully",
    expect.stringContaining('<invoked-skill name="review" source="workspace" dir="/workspace/.agents/skills/review">\nReview src/a.ts carefully'),
  ])
})

test("$1 to $9 take shell-style words, and arguments without placeholders are added after the skill", async () => {
  expect(shellWords(`"Ada Lovelace" 'x y' plain\\ word "a\\"b" ''`)).toEqual(["Ada Lovelace", "x y", "plain word", 'a"b', ""])
  const w = engineWorld([say("ok"), say("ok")])
  files(w, {
    ".agents/skills/greet/SKILL.md": "Say hello to $1, then to $2. Ignore $3.",
    ".agents/skills/plain/SKILL.md": "Do the plain thing.",
  })
  const id = await w.start({ text: `/greet "Ada Lovelace" 'Grace Hopper'` })
  await w.send(id, "/plain with <care>")
  const [greet, plain] = await invoked(w, id)
  expect(greet!.bodyMd).toBe("Say hello to Ada Lovelace, then to Grace Hopper. Ignore .")
  expect(plain!.bodyMd).toBe("Do the plain thing.\n\n<skill-arguments>\nwith <care>\n</skill-arguments>")
})

test("several skills at the start of a message all run with no arguments, and plain paths are not skills", async () => {
  const w = engineWorld([say("ok"), say("ok"), say("ok")])
  files(w, { ".agents/skills/a/SKILL.md": "A: $ARGUMENTS.", ".claude/skills/b/SKILL.md": "B: $ARGUMENTS." })
  const id = await w.start({ text: "/a /b then this" })
  expect((await invoked(w, id)).map((skill) => [skill.handle, skill.args, skill.bodyMd])).toEqual([
    ["a", "", "A: ."],
    ["b", "", "B: ."],
  ])
  await w.send(id, "/workspace/src/main.rs is broken")
  await w.send(id, "/nothing-here please")
  expect(await invoked(w, id)).toHaveLength(2)
})

test("a skill called the same as one of your personal skills needs its prefix, and the error lists both", async () => {
  const w = engineWorld([say("ok"), say("ok")])
  personal(w, "tdd", "Personal TDD steps for $ARGUMENTS.")
  files(w, { ".agents/skills/tdd/SKILL.md": "Workspace TDD steps." })
  const res = await w.api("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "/tdd the parser" })
  expect(res.status).toBe(409)
  expect(await errorOf(res)).toEqual({
    code: "skill_ambiguous",
    message: "More than one skill is called /tdd. Use one of /personal:tdd, /workspace:tdd instead.",
    details: { handles: ["personal:tdd", "workspace:tdd"] },
  })
  expect(w.ctx.db.get<{ n: number }>("SELECT count(*) AS n FROM sessions")!.n).toBe(0)

  const id = await w.start({ text: "/personal:tdd the parser" })
  expect(await invoked(w, id)).toMatchObject([{ source: "personal", handle: "personal:tdd", bodyMd: "Personal TDD steps for the parser." }])
  await w.send(id, "/workspace:tdd")
  expect((await invoked(w, id))[1]).toMatchObject({ source: "workspace", handle: "workspace:tdd" })
})

test("skills in different top-level folders get the folder name as their prefix when they differ", async () => {
  const w = engineWorld()
  files(w, {
    "api/.agents/skills/lint/SKILL.md": "Lint the API.",
    "web/.agents/skills/lint/SKILL.md": "Lint the web app.",
    "wt-a/.claude/skills/deploy/SKILL.md": "Deploy.",
    "wt-b/.claude/skills/deploy/SKILL.md": "Deploy.",
  })
  const found = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills`)
  expect(found.skills.map((skill) => [skill.handle, skill.path])).toEqual([
    ["api:lint", "/workspace/api/.agents/skills/lint/SKILL.md"],
    ["web:lint", "/workspace/web/.agents/skills/lint/SKILL.md"],
    ["deploy", "/workspace/wt-a/.claude/skills/deploy/SKILL.md"],
  ])
})

test("unknown prefixes, broken skills and too many skills are refused with a reason", async () => {
  const w = engineWorld()
  files(w, {
    ".agents/skills/broken/SKILL.md": "---\nname: [oops\n---\nbody",
    ...Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((name) => [`.agents/skills/${name}/SKILL.md`, "fine"])),
  })
  const post = (text: string) => w.api("POST", `/api/workspaces/${w.teamWs}/sessions`, { text })
  expect((await post("/workspace:nope")).status).toBe(404)
  expect((await post("/personal:nope")).status).toBe(404)
  const broken = await post("/broken now")
  expect(broken.status).toBe(422)
  expect((await errorOf(broken)).message).toMatch(
    /^The skill \/broken can't be used\. The settings between the --- lines at the top aren't valid YAML.* Fix its SKILL.md and try again\.$/,
  )
  const many = await post("/a /b /c /d /e /f")
  expect(many.status).toBe(400)
  expect((await errorOf(many)).message).toBe("A message can start at most 5 skills. Send the others in another message.")
  const twice = await post("/a /a")
  expect(twice.status).toBe(400)
  expect((await errorOf(twice)).message).toBe("/a is in the message twice. Remove the extra one.")
  expect(w.ctx.db.get<{ n: number }>("SELECT count(*) AS n FROM sessions")!.n).toBe(0)
})

test("a skill people can't invoke is refused after a slash, and one only people invoke stays out of the agent's list", async () => {
  const w = engineWorld([say("ok")])
  files(w, {
    ".agents/skills/agent-only/SKILL.md": skillMd({ "user-invocable": "false", description: "For the agent" }, "agent body"),
    ".agents/skills/person-only/SKILL.md": skillMd({ "disable-model-invocation": "true", description: "For people" }, "person body"),
    ".agents/skills/off/SKILL.md": skillMd({ "user-invocable": "false", "disable-model-invocation": "true" }, "off body"),
  })
  const refused = await w.api("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "/agent-only now" })
  expect(refused.status).toBe(400)
  expect((await errorOf(refused)).message).toMatch(/^\/agent-only can't be started with \/\. Only the agent uses it/)
  const off = await w.api("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "/off" })
  expect((await errorOf(off)).message).toMatch(/^\/off is turned off in its SKILL\.md/)
  const id = await w.start({ text: "/person-only now" })
  expect((await invoked(w, id)).map((skill) => skill.name)).toEqual(["person-only"])
  const snapshot = (await w.events(id)).find((e) => e.kind === "workspace_context_snapshot")!.snapshot as ContextSnapshot
  expect(snapshot.skills.map((skill) => skill.name)).toEqual(["agent-only"])
  expect(w.llm.calls[0]!.system).toContain(
    '<skill name="agent-only" source="workspace" path="/workspace/.agents/skills/agent-only/SKILL.md"> For the agent </skill>',
  )
  expect(w.llm.calls[0]!.system).not.toContain("person-only")
})

test("the agent loads a personal skill by name, but not one marked for people only or one belonging to someone else", async () => {
  const w = engineWorld([
    use(["personal_skill_read", { name: "personal:tdd" }], ["personal_skill_read", { name: "manual" }], ["personal_skill_read", { name: "bobs" }]),
    say("ok"),
  ])
  personal(w, "tdd", "Red, green, refactor.")
  personal(w, "manual", "Only when asked.", { disableModelInvocation: true })
  createSkill(w.ctx, w.bob, { name: "bobs", description: "b", bodyMd: "Bob's.", disableModelInvocation: false, userInvocable: true, argumentHint: "" })
  const id = await w.start({ text: "hi" })

  const results = (await w.events(id)).filter((e) => e.kind === "tool_result")
  expect(results.map((r) => [r.output, r.isError])).toEqual([
    ['<personal-skill name="tdd">\nRed, green, refactor.\n</personal-skill>', false],
    [expect.stringContaining('There is no personal skill called "manual"'), true],
    [expect.stringContaining('There is no personal skill called "bobs"'), true],
  ])
  expect(w.llm.calls[0]!.system).toContain('<skill name="tdd" source="personal"> tdd skill </skill>')
  expect(w.llm.safety).toEqual([])
})

test("the skills list shows personal and workspace skills with their handles, filtered by a search", async () => {
  const w = engineWorld()
  personal(w, "notes", "x", { argumentHint: "[topic]" })
  files(w, { "app/.agents/skills/build/SKILL.md": skillMd({ description: "Build the app" }, "b"), ".agents/skills/build/SKILL.md": "root build" })
  const all = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills?cwd=app`)
  expect(all).toMatchObject({ cwd: "app", cwdMissing: false })
  expect(all.skills.map((skill) => [skill.source, skill.handle, skill.description, skill.argumentHint])).toEqual([
    ["personal", "notes", "notes skill", "[topic]"],
    ["workspace", "build", "Build the app", ""],
  ])
  expect((await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills?q=NOTE`)).skills.map((skill) => skill.name)).toEqual(["notes"])
  expect((await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills?cwd=gone`)).cwdMissing).toBe(true)
  expect((await w.api("GET", `/api/workspaces/${w.teamWs}/skills?cwd=..`)).status).toBe(400)
  expect((await client(w.ctx, w.carol)("GET", `/api/workspaces/${w.teamWs}/skills`)).status).toBe(404)
})

test("the workspace's skill list says which skill files were skipped and why", async () => {
  const w = engineWorld()
  files(w, { ".agents/skills/Bad Name/SKILL.md": "x", ".agents/skills/dup/SKILL.md": "a", ".claude/skills/dup/SKILL.md": "b" })
  const found = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills`)
  expect(found.problems).toEqual([
    {
      path: "/workspace/.agents/skills/Bad Name/SKILL.md",
      problem: expect.stringContaining("can't be used as a skill name"),
      name: "bad name",
      scope: "workspace",
    },
    { path: "/workspace/.claude/skills/dup/SKILL.md", problem: expect.stringContaining(".agents"), name: "dup", scope: "workspace" },
  ])
})

test("the same skill copied into .agents/skills and .claude/skills is listed once without a problem, while a different copy is reported", async () => {
  const w = engineWorld([say("ok")])
  const same = skillMd({ description: "Review" }, "Review it.")
  files(w, {
    ".agents/skills/review/SKILL.md": same,
    ".claude/skills/review/SKILL.md": same,
    ".agents/skills/deploy/SKILL.md": skillMd({ description: "Deploy" }, "Deploy it."),
    ".claude/skills/deploy/SKILL.md": skillMd({ description: "Deploy" }, "Deploy it differently."),
  })
  const view = await w.api.json<WorkspaceSkills>("GET", `/api/workspaces/${w.teamWs}/skills`)
  expect(view.skills.map((skill) => skill.path).sort()).toEqual(["/workspace/.agents/skills/deploy/SKILL.md", "/workspace/.agents/skills/review/SKILL.md"])
  expect(view.problems).toEqual([
    expect.objectContaining({
      path: "/workspace/.claude/skills/deploy/SKILL.md",
      problem: "It has the same name as /workspace/.agents/skills/deploy/SKILL.md, which is used instead.",
    }),
  ])
})

test("a workspace with no skills still explains .agents/skills/<name>/SKILL.md and omits personal_skill_read", async () => {
  const w = engineWorld([say("ok")])
  await w.start({ text: "hello" })

  const call = w.llm.calls[0]!
  expect(call.system).toContain(".agents/skills/<name>/SKILL.md")
  expect(call.system).not.toContain("personal_skill_read")
  expect(toolNames(call)).not.toContain("personal_skill_read")
})

test("personal_skill_read is added and removed when drivers with different personal skills take over", async () => {
  const w = engineWorld([say("done for alice"), use(["personal_skill_read", { name: "triage" }]), say("checked triage"), say("back to alice")])
  createSkill(w.ctx, w.bob, {
    name: "triage",
    description: "Triage incidents.",
    bodyMd: "Check error rates first.",
    disableModelInvocation: false,
    userInvocable: true,
    argumentHint: "",
  })

  const id = await w.start({ text: "start" })
  expect(toolNames(w.llm.calls[0]!)).not.toContain("personal_skill_read")
  expect(w.llm.calls[0]!.system).not.toContain("personal_skill_read")

  await client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/messages`, { text: "please triage this" })
  await w.idle()

  const bobCall = w.llm.calls[1]!
  expect(toolNames(bobCall)).toContain("personal_skill_read")
  expect(bobCall.system).toContain("personal_skill_read")
  expect(JSON.stringify(bobCall.tools)).not.toContain("for example tdd")
  expect((await w.events(id)).find((e) => e.kind === "tool_result")?.output).toContain("Check error rates first.")

  await w.send(id, "thanks")
  const aliceAgain = w.llm.calls.at(-1)!
  expect(toolNames(aliceAgain)).not.toContain("personal_skill_read")
  expect(aliceAgain.system).not.toContain("personal_skill_read")
  expect(JSON.stringify(aliceAgain.messages)).toContain("[Earlier call to personal_skill_read:")
})

test("a scheduled run with workspace skills omits personal_skill_read from both its tool list and system prompt", async () => {
  const w = engineWorld([say("Report ready.")])
  files(w, { ".agents/skills/ops/SKILL.md": skillMd({ description: "Ops checks" }, "Check logs.") })
  const sched = createSchedule(w.ctx, w.alice, w.teamWs, {
    name: "ops-check",
    prompt: "Run ops checks.",
    mode: "execution",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    maxRuntimeMin: 20,
    enabled: true,
  })
  const due = new Date(Date.parse(w.ctx.db.get<{ next_fire_at: string }>("SELECT next_fire_at FROM schedules WHERE id = ?", sched)!.next_fire_at) + 1000)
  tickSchedules(w.ctx, due)
  await w.idle()

  const call = w.llm.calls[0]!
  expect(call.system).toContain('<skill name="ops" source="workspace"')
  expect(call.system).not.toContain("personal_skill_read")
  expect(toolNames(call)).not.toContain("personal_skill_read")
})
