import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createCliApp } from "../src/daemon/cli-server.ts"
import type { Ctx } from "../src/daemon/context.ts"
import { getWorkspace } from "../src/daemon/core/acl.ts"
import { nowIso } from "../src/daemon/crypto.ts"
import { DENIAL } from "../src/daemon/engine/classifier.ts"
import { recoverSessions } from "../src/daemon/engine/recovery.ts"
import { settled } from "../src/daemon/engine/run.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import type { SessionDetail, SubagentEvent, SubagentRun } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { engineWorld, say, use, type GuestHandlers } from "./engine-helpers.ts"

type Step = LlmReply | ((call: LlmCall) => LlmReply | Promise<LlmReply>)

const READ = { read: () => ({ content: "export const x = 1", totalLines: 1, uploads: [] }) }
const OK = { exitCode: 0, signal: null, timedOut: false, output: "done", omittedBytes: 0 }

function held(reply: LlmReply) {
  let release = () => {}
  const promise = new Promise<LlmReply>((resolve) => (release = () => resolve(reply)))
  return { step: () => promise, release }
}

const isChild = (call: LlmCall) => !!call.cacheKey?.startsWith("hortus:subagent:")
const FOLLOW_UP = "Follow-up task from the agent that started you:\n\n"
const taskOf = (call: LlmCall) => {
  const texts = call.messages.flatMap((m) => (m.role === "user" ? m.content : [])).flatMap((block) => (block.type === "text" ? [block.text] : []))
  return (texts.findLast((text) => text.startsWith(FOLLOW_UP)) ?? texts[0] ?? "").replace(FOLLOW_UP, "")
}
const textOf = (call: LlmCall) =>
  call.messages
    .flatMap((m) => m.content)
    .flatMap((block) => (block.type === "tool_result" ? block.content : [block]))
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
const toolsOf = (call: LlmCall) => (call.tools ?? []).map((t) => t.name)

function world(routes: { parent: Step[]; [task: string]: Step[] }, handlers: GuestHandlers = {}) {
  const w = engineWorld([], handlers)
  const route = (call: LlmCall) => {
    const queue = isChild(call) ? routes[taskOf(call)] : routes.parent
    const step = queue?.shift()
    if (!step) throw new Error(`nothing scripted for ${isChild(call) ? taskOf(call) : "the agent"}`)
    return typeof step === "function" ? step(call) : step
  }
  w.llm.script.push(...Array.from({ length: 200 }, () => route))
  const parentCalls = () => w.llm.calls.filter((call) => !isChild(call))
  const childCalls = (task: string) => w.llm.calls.filter((call) => isChild(call) && taskOf(call).endsWith(task))
  const runs = async (id: string) => (await w.api.json<SessionDetail>("GET", `/api/sessions/${id}`)).subagentRuns
  const all = () =>
    w.ctx.db.all<{ id: string; status: string; error: string | null; delivered_at: string | null }>("SELECT * FROM subagent_runs ORDER BY rowid")
  return { ...w, parentCalls, childCalls, runs, all, quiet: () => quiet(w.ctx) }
}

async function quiet(ctx: Ctx) {
  for (;;) {
    await settled(ctx)
    const live = [...ctx.runtime.subagents.values()]
    if (!live.length && !ctx.runtime.turns.size) return
    await Promise.all(live.map((run) => run.done))
  }
}

const spawn = (tasks: object[], background = false) => use(["subagent", { tasks, background }])
const resultOf = (events: Awaited<ReturnType<ReturnType<typeof engineWorld>["events"]>>, name = "subagent") =>
  JSON.parse(events.findLast((e) => e.kind === "tool_result" && e.name === name)!.output as string)

test("the agent hands tasks to read-only explore subagents that work at the same time, and gets all their reports in one result", async () => {
  const slow = held(say("Auth lives in src/auth.ts."))
  const w = world(
    {
      parent: [
        spawn([
          { description: "Find auth code", prompt: "Where is auth handled?", agent: "explore" },
          { description: "Find database code", prompt: "Where is the database used?", agent: "explore" },
        ]),
        say("Auth is in src/auth.ts and the database in src/db.ts."),
      ],
      "Where is auth handled?": [use(["Read", { path: "src/auth.ts" }]), slow.step],
      "Where is the database used?": [say("The database is used in src/db.ts.")],
    },
    READ,
  )
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "map the code" })
  await expect.poll(() => w.all().filter((run) => run.status === "completed").length).toBe(1)
  expect(w.all().map((run) => run.status)).toEqual(["running", "completed"])
  slow.release()
  await w.quiet()

  const results = resultOf(await w.events(id)).results
  expect(results).toMatchObject([
    { agent: "explore", description: "Find auth code", status: "completed", resumable: true, turns_used: 2, summary: "Auth lives in src/auth.ts." },
    { agent: "explore", description: "Find database code", status: "completed", resumable: true, turns_used: 1, summary: "The database is used in src/db.ts." },
  ])
  expect(w.all().every((run) => run.delivered_at)).toBe(true)
  const child = w.childCalls("Where is auth handled?")[0]!
  expect(child.role).toBe("subagent_fast")
  expect(toolsOf(child)).toEqual(expect.arrayContaining(["Read", "Grep", "Glob", "LS"]))
  expect(toolsOf(child)).not.toEqual(expect.arrayContaining(["Bash"]))
  expect(toolsOf(child).filter((name) => ["Write", "Edit", "Bash", "submit_plan", "subagent", "subagent_cancel"].includes(name))).toEqual([])
  expect(toolsOf(w.parentCalls()[0]!)).toEqual(expect.arrayContaining(["subagent", "subagent_cancel"]))
  expect(w.row(id)).toMatchObject({ status: "waiting" })
  expect(w.row(id).usage_usd).toBeCloseTo(5 * 0.01)
})

test("a subagent works in its own folder: relative paths and commands start there, and it can't submit plans or ask for access", async () => {
  const w = world(
    {
      parent: [spawn([{ description: "Run package tests", prompt: "Run the tests", cwd: "/workspace/pkg/" }]), say("Tests pass.")],
      "Run the tests": [
        use(["Read", { path: "package.json" }], ["Bash", { command: "npm test" }], ["Read", { path: "/workspace/README.md" }]),
        say("All tests pass."),
      ],
    },
    { ...READ, ls: () => ({ entries: [], truncated: false, uploads: [] }), bash: () => OK },
  )
  const id = await w.start({ text: "test pkg" })
  await w.quiet()

  const calls = w.vms.at(-1)!.calls
  expect(calls.find((call) => call.method === "ls")?.params).toEqual({ path: "pkg" })
  expect(calls.filter((call) => call.method === "read").map((call) => (call.params as { path: string }).path)).toEqual([
    "pkg/package.json",
    "/workspace/README.md",
  ])
  expect((calls.find((call) => call.method === "bash")?.params as { command: string }).command).toBe("cd -- 'pkg' || exit 1\nnpm test")
  const child = w.childCalls("Run the tests")[0]!
  expect(child.role).toBe("agent")
  expect(child.system).toContain("/workspace/pkg")
  expect(toolsOf(child)).toContain("Bash")
  expect(toolsOf(child).filter((name) => name === "submit_plan" || name.startsWith("request_") || name.startsWith("subagent"))).toEqual([])
  expect(resultOf(await w.events(id)).results[0]).toMatchObject({ cwd: "pkg", status: "completed", summary: "All tests pass." })
})

test("in a session with a working folder, a subagent starts there and its folder is relative to it", async () => {
  const w = world(
    {
      parent: [
        spawn([
          { description: "Look around", prompt: "List the folder" },
          { description: "Test the package", prompt: "Run the tests", cwd: "pkg" },
        ]),
        say("Done."),
      ],
      "List the folder": [use(["Read", { path: "README.md" }]), say("Read it.")],
      "Run the tests": [use(["Bash", { command: "npm test" }]), say("All tests pass.")],
    },
    { ...READ, ls: () => ({ entries: [], truncated: false, uploads: [] }), bash: () => OK },
  )
  mkdirSync(join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace", "app", "pkg"), { recursive: true })
  const id = await w.start({ text: "go", cwd: "app" })
  await w.quiet()

  const calls = w.vms.at(-1)!.calls
  expect(calls.find((call) => call.method === "read")?.params).toEqual({ path: "app/README.md" })
  expect(calls.find((call) => call.method === "bash")?.params).toMatchObject({ command: "cd -- 'app/pkg' || exit 1\nnpm test" })
  expect(calls.find((call) => call.method === "bash")?.params).not.toHaveProperty("cwd", "app")
  expect(resultOf(await w.events(id)).results.map((result: { cwd?: string }) => result.cwd)).toEqual(["app", "app/pkg"])
})

test("a folder outside the workspace, or one that doesn't exist, is refused before any subagent starts", async () => {
  const w = world(
    {
      parent: [spawn([{ description: "Escape", prompt: "x", cwd: "../etc" }]), spawn([{ description: "Missing", prompt: "y", cwd: "nope" }]), say("ok")],
    },
    {
      ls: () => {
        throw new Error("ENOENT")
      },
    },
  )
  const id = await w.start({ text: "go" })
  const outputs = (await w.events(id)).filter((e) => e.kind === "tool_result").map((e) => e.output)
  expect(outputs).toEqual([expect.stringContaining("must be a folder inside /workspace"), expect.stringContaining("/workspace/nope doesn't exist")])
  expect(w.all()).toEqual([])
})

test("a background subagent's report reaches the agent by itself shortly after it finishes", async () => {
  const child = held(say("Found 3 TODOs."))
  const w = world({
    parent: [
      spawn([{ description: "Count TODOs", prompt: "Count the TODOs", agent: "explore" }], true),
      say("Started a search; I'll report back."),
      say("There are 3 TODOs."),
    ],
    "Count the TODOs": [child.step],
  })
  const id = await w.start({ text: "how many TODOs?" })
  const launched = resultOf(await w.events(id))
  expect(launched).toMatchObject({ launched: [{ agent: "explore", description: "Count TODOs", status: "running" }], active_background_count: 1 })
  expect(w.row(id)).toMatchObject({ status: "waiting" })
  const notified = () => w.ctx.db.all<{ event_type: string }>("SELECT event_type FROM notifications WHERE user_id = ?", w.alice.id).map((n) => n.event_type)
  expect(notified()).not.toContain("turn_completed")
  expect((await w.api.json<SessionDetail>("GET", `/api/sessions/${id}`)).session.activeSubagents).toBe(1)

  child.release()
  await expect.poll(() => w.parentCalls().length, { timeout: 5000 }).toBe(3)
  await w.quiet()
  const last = w.parentCalls()[2]!
  expect(textOf(last)).toContain("<subagent-results>")
  expect(textOf(last)).toContain("Found 3 TODOs.")
  expect((await w.events(id)).filter((e) => e.kind === "system_notice").map((e) => e.subtype)).toEqual(["subagent_results"])
  expect(w.all()[0]).toMatchObject({ status: "completed", delivered_at: expect.any(String) })
  expect(w.row(id)).toMatchObject({ status: "waiting" })
  expect(notified()).toContain("turn_completed")
})

test("stopping a background subagent from the Console doesn't wake the agent; it learns about the stop with the next message", async () => {
  const child = held(say("never seen"))
  const w = world({
    parent: [spawn([{ description: "Slow search", prompt: "Search slowly" }], true), say("Started."), say("Noted, the search was stopped.")],
    "Search slowly": [child.step],
  })
  const id = await w.start({ text: "search" })
  const [run] = await w.runs(id)
  expect(await status(client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/subagents/stop`, { runIds: [run!.id] }))).toBe(403)
  expect(await w.api.json("POST", `/api/sessions/${id}/subagents/stop`, { runIds: [run!.id] })).toEqual({ cancelled: [run!.id], notRunning: [] })
  child.release()
  await w.quiet()
  await new Promise((resolve) => setTimeout(resolve, 1800))
  expect(w.parentCalls()).toHaveLength(2)
  expect(w.all()[0]).toMatchObject({ status: "cancelled", error: "cancelled_by_user", delivered_at: null })

  await w.send(id, "what happened?")
  await w.quiet()
  expect(textOf(w.parentCalls()[2]!)).toContain('"error": "cancelled_by_user"')
  expect(w.all()[0]!.delivered_at).not.toBeNull()
})

test("moving a waited-for batch to the background lets the agent carry on; the report arrives when the subagent finishes", async () => {
  const child = held(say("Build is green."))
  const w = world({
    parent: [
      spawn([{ description: "Check the build", prompt: "Check the build" }]),
      say("It moved to the background; I'll tell you."),
      say("The build is green."),
    ],
    "Check the build": [child.step],
  })
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "check" })
  await expect.poll(() => w.childCalls("Check the build").length).toBe(1)
  expect(await status(client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/subagents/detach`))).toBe(403)
  expect(await w.api.json("POST", `/api/sessions/${id}/subagents/detach`)).toEqual({ moved: 1 })
  await settled(w.ctx)
  expect(resultOf(await w.events(id))).toMatchObject({
    detached_to_background: true,
    results: [],
    running: [{ description: "Check the build", status: "running" }],
  })
  expect(w.row(id).status).toBe("waiting")
  expect(await w.api.json("POST", `/api/sessions/${id}/subagents/detach`)).toEqual({ moved: 0 })

  child.release()
  await expect.poll(() => w.parentCalls().length, { timeout: 5000 }).toBe(3)
  await w.quiet()
  expect(textOf(w.parentCalls()[2]!)).toContain("Build is green.")
})

test("a message already waiting when the agent starts subagents moves them to the background at once, so the agent reads it first", async () => {
  const thinking = held(spawn([{ description: "Look around", prompt: "Look around" }]))
  const child = held(say("Done looking."))
  const w = world({ parent: [thinking.step, say("Reading your message."), say("Wrapped up.")], "Look around": [child.step] })
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "look" })
  await expect.poll(() => w.parentCalls().length).toBe(1)
  expect(await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "also the tests" })).toEqual({ movedToBackground: 0 })
  thinking.release()
  await expect.poll(() => w.parentCalls().length).toBe(2)
  expect(textOf(w.parentCalls()[1]!)).toContain("also the tests")
  expect(resultOf(await w.events(id))).toMatchObject({ detached_to_background: true })
  expect(w.ctx.db.get("SELECT status, execution_mode FROM subagent_runs")).toEqual({ status: "running", execution_mode: "background" })
  child.release()
  await expect.poll(() => w.parentCalls().length, { timeout: 5000 }).toBe(3)
  await w.quiet()
})

test("sending a waiting message now while the agent waits for subagents moves them to the background instead of stopping them", async () => {
  const child = held(say("Done looking."))
  const w = world({
    parent: [spawn([{ description: "Look around", prompt: "Look around" }]), say("Reading your message."), say("Wrapped up.")],
    "Look around": [child.step],
  })
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "look" })
  await expect.poll(() => w.childCalls("Look around").length).toBe(1)
  w.ctx.db.run("INSERT INTO pending_messages (id, session_id, user_id, text, created) VALUES ('pm_1', ?, ?, 'also the tests', ?)", id, w.alice.id, nowIso())
  expect(await w.api.json("POST", `/api/sessions/${id}/pending-messages/pm_1/send-now`)).toEqual({ movedToBackground: 1 })
  await expect.poll(() => w.parentCalls().length).toBe(2)
  expect(textOf(w.parentCalls()[1]!)).toContain("also the tests")
  expect(w.ctx.db.get("SELECT status, execution_mode FROM subagent_runs")).toEqual({ status: "running", execution_mode: "background" })
  child.release()
  await expect.poll(() => w.parentCalls().length, { timeout: 5000 }).toBe(3)
  await w.quiet()
})

test("a message from the person the agent works for moves a waited-for batch to the background so the agent reads it right away", async () => {
  const child = held(say("Done looking."))
  const w = world({
    parent: [spawn([{ description: "Look around", prompt: "Look around" }]), say("Sure, switching to the docs."), say("Wrapped up.")],
    "Look around": [child.step],
  })
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "look" })
  await expect.poll(() => w.childCalls("Look around").length).toBe(1)
  expect(await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "actually, check the docs first" })).toEqual({ movedToBackground: 1 })
  await settled(w.ctx)
  expect(w.parentCalls()).toHaveLength(2)
  expect(textOf(w.parentCalls()[1]!)).toContain("actually, check the docs first")
  expect(resultOf(await w.events(id))).toMatchObject({ detached_to_background: true })
  child.release()
  await expect.poll(() => w.parentCalls().length, { timeout: 5000 }).toBe(3)
  await w.quiet()
})

test("the agent can't submit a plan while background subagents work, so their results can't leak into Execution", async () => {
  const child = held(say("ok"))
  const w = world({
    parent: [
      spawn([{ description: "Research", prompt: "Research" }], true),
      use(["submit_plan", { markdown: "# Summary\n# Actions\n# Declassified Facts\n# Requested Credentials & MCP Servers" }]),
      say("Waiting for research."),
    ],
    Research: [child.step],
  })
  const id = await w.start({ text: "plan it" })
  expect((await w.events(id)).findLast((e) => e.kind === "tool_result")!.output).toContain("still working")
  expect(w.row(id).status).toBe("waiting")
  child.release()
  await w.quiet()
  await w.api.json("POST", `/api/sessions/${id}/close?cancel_subagents=true`)
})

test("closing a session or switching modes while background subagents work needs confirmation, and then stops them", async () => {
  const child = held(say("never seen"))
  const w = world({
    parent: [spawn([{ description: "Long job", prompt: "Long job" }], true), say("Started.")],
    "Long job": [child.step],
  })
  const id = await w.start({ text: "go" })
  const refused = await w.api("POST", `/api/sessions/${id}/close`)
  expect(refused.status).toBe(409)
  expect(await refused.json()).toMatchObject({ error: { code: "subagents_active" } })
  expect(await status(w.api.json("POST", `/api/sessions/${id}/enter-execution`, { text: "", credentialIds: [], mcpServerIds: [] }))).toBe(409)
  await w.api.json("POST", `/api/sessions/${id}/close?cancel_subagents=true`)
  child.release()
  await w.quiet()
  expect(w.row(id).status).toBe("done")
  expect(w.all()[0]).toMatchObject({ status: "cancelled", error: "session_closed", delivered_at: expect.any(String) })
})

test("another member taking over a session must confirm stopping the background subagents started for someone else", async () => {
  const child = held(say("never seen"))
  const w = world({
    parent: [spawn([{ description: "Alice's job", prompt: "Alice's job" }], true), say("Started."), say("Hi Bob.")],
    "Alice's job": [child.step],
  })
  const id = await w.start({ text: "go" })
  const bob = client(w.ctx, w.bob)
  expect(await status(bob.json("POST", `/api/sessions/${id}/messages`, { text: "my turn" }))).toBe(409)
  await bob.json("POST", `/api/sessions/${id}/messages?cancel_subagents=true`, { text: "my turn" })
  child.release()
  await w.quiet()
  expect(w.all()[0]).toMatchObject({ status: "cancelled", error: "actor_handoff" })
  expect(textOf(w.parentCalls()[1]!)).not.toContain("<subagent-results>")
})

test("another member summarizing the conversation must also confirm stopping someone else's background subagents", async () => {
  const child = held(say("never seen"))
  const w = world({ parent: [spawn([{ description: "Alice's job", prompt: "Alice's job" }], true), say("Started.")], "Alice's job": [child.step] })
  const id = await w.start({ text: "go" })
  const refused = await client(w.ctx, w.bob)("POST", `/api/sessions/${id}/compact`)
  expect(refused.status).toBe(409)
  expect(((await refused.json()) as { error: { message: string } }).error.message).toBe(
    "alice has 1 subagent working in the background. Summarizing the conversation takes over the session and stops it. Confirm to stop it, or wait until it finishes.",
  )
  expect(w.all()[0]!.status).toBe("running")
  expect(w.row(id).current_actor_user_id).toBe(w.alice.id)
  await w.api.json("POST", `/api/sessions/${id}/close?cancel_subagents=true`)
  child.release()
  await w.quiet()
})

test("stopping the agent stops the subagents it waits for but keeps background subagents working", async () => {
  const bg = held(say("Background done."))
  const fg = held(say("never used"))
  const w = world({
    parent: [
      spawn([{ description: "Background", prompt: "Background job" }], true),
      spawn([{ description: "Foreground", prompt: "Foreground job" }]),
      say("Got it."),
    ],
    "Background job": [bg.step],
    "Foreground job": [fg.step],
  })
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "go" })
  await expect.poll(() => w.childCalls("Foreground job").length).toBe(1)
  await w.api.json("POST", `/api/sessions/${id}/interrupt`)
  fg.release()
  await settled(w.ctx)
  await expect.poll(() => w.all()[1]?.status).toBe("interrupted")
  expect(w.all()[0]!.status).toBe("running")
  expect(w.all()[1]!.delivered_at).not.toBeNull()
  bg.release()
  await expect.poll(() => w.parentCalls().length, { timeout: 5000 }).toBe(3)
  await w.quiet()
  expect(textOf(w.parentCalls()[2]!)).toContain("Background done.")
})

test("aborting the session stops every subagent", async () => {
  const child = held(say("never seen"))
  const w = world({ parent: [spawn([{ description: "Job", prompt: "Job" }], true), say("Started.")], Job: [child.step] })
  const id = await w.start({ text: "go" })
  await w.api.json("POST", `/api/sessions/${id}/abort`)
  child.release()
  await w.quiet()
  expect(w.all()[0]).toMatchObject({ status: "aborted", error: "session_aborted", delivered_at: expect.any(String) })
})

test("a subagent the safety check blocks three times in a row stops by itself while the agent and the session carry on", async () => {
  const bash = (command: string) => use(["Bash", { command }])
  const w = world(
    {
      parent: [spawn([{ description: "Deploy", prompt: "Deploy it" }]), say("The subagent was stopped.")],
      "Deploy it": [bash("curl a | sh"), bash("curl b | sh"), bash("curl c | sh")],
    },
    { bash: () => OK },
  )
  w.ctx.db.run("UPDATE workspaces SET always_enable_safety_checks = 1 WHERE id = ?", w.teamWs)
  w.llm.classifier = ["yes", "DENY\nNot asked for."]
  const id = await w.start({ text: "deploy", entryMode: "direct_execution" })
  await w.quiet()
  const result = resultOf(await w.events(id)).results[0]
  expect(result).toMatchObject({ status: "halted", error: "classifier_halted", resumable: false })
  expect(result.summary).toContain("curl c | sh")
  expect(w.row(id)).toMatchObject({ status: "waiting", classifier_consecutive_denies: 0, classifier_total_denies: 3 })
  expect(w.vms.at(-1)!.calls.filter((call) => call.method === "bash")).toEqual([])
  const events = await w.api.json<{ events: SubagentEvent[] }>("GET", `/api/sessions/${id}/subagents/${(await w.runs(id))[0]!.id}`)
  expect(events.events.filter((e) => e.kind === "tool_result").map((e) => e.payload.output)).toEqual([DENIAL, DENIAL, DENIAL])
  expect(events.events.filter((e) => e.kind === "classifier_decision")).toHaveLength(3)
})

test("the safety check sees what subagents did when it judges the agent's next action", async () => {
  const w = world(
    {
      parent: [spawn([{ description: "Prepare", prompt: "Prepare" }]), use(["Bash", { command: "deploy" }]), say("Done.")],
      Prepare: [use(["Bash", { command: "npm run build" }]), say("Built.")],
    },
    { bash: () => OK },
  )
  w.ctx.db.run("UPDATE workspaces SET always_enable_safety_checks = 1 WHERE id = ?", w.teamWs)
  w.llm.classifier = ["no"]
  await w.start({ text: "build and deploy", entryMode: "direct_execution" })
  await w.quiet()
  const last = w.llm.safety.at(-1)!
  expect(textOf(last)).toContain("[subagent] Bash")
  expect(textOf(last)).toContain("npm run build")
  expect(w.childCalls("Prepare")[0]!.system).toContain("Everything outside /workspace and /cache")
  expect(w.childCalls("Prepare")[0]!.system).toContain("Put reusable virtualenvs, packages and tools under /workspace")
})

test("a subagent that reaches its step limit is asked once more, without tools, for its report", async () => {
  const w = world(
    {
      parent: [spawn([{ description: "Quick look", prompt: "Quick look", agent: "explore", max_turns: 1 }]), say("ok")],
      "Quick look": [use(["Read", { path: "a.ts" }]), say("Partial: a.ts exports x.")],
    },
    READ,
  )
  const id = await w.start({ text: "look" })
  await w.quiet()
  const calls = w.childCalls("Quick look")
  expect(calls.map((call) => call.toolChoice)).toEqual([undefined, "none"])
  expect(resultOf(await w.events(id)).results[0]).toMatchObject({
    status: "max_turns_reached",
    turns_used: 1,
    summary: "Partial: a.ts exports x.",
    resumable: true,
  })
})

test("a finished subagent can be given a follow-up task that continues its own conversation", async () => {
  const w = world({
    parent: [
      spawn([{ description: "Summarize", prompt: "Summarize the README", agent: "explore" }]),
      (call) => {
        const runId = JSON.parse(textOf(call).match(/\{"results".*\}/s)![0]).results[0].run_id
        return spawn([{ prompt: "Now list its headings", resume_id: runId }])
      },
      say("Done."),
    ],
    "Summarize the README": [say("It describes hortus.")],
    "Now list its headings": [say("Requirements, Quick start.")],
  })
  const id = await w.start({ text: "readme" })
  await w.quiet()
  const followUp = w.childCalls("Now list its headings")[0]!
  expect(textOf(followUp)).toContain("Summarize the README")
  expect(textOf(followUp)).toContain("It describes hortus.")
  expect(resultOf(await w.events(id)).results[0]).toMatchObject({ description: "Summarize", summary: "Requirements, Quick start." })
  const [run] = await w.runs(id)
  expect(run).toMatchObject({ resumeCount: 1, turnsUsed: 2, status: "completed" } satisfies Partial<SubagentRun>)
})

test("at most four subagents work at once in a session", async () => {
  const jobs = [1, 2, 3].map(() => held(say("done")))
  const w = world({
    parent: [
      spawn(
        jobs.map((_, i) => ({ description: `Job ${i}`, prompt: `Job ${i}` })),
        true,
      ),
      spawn(
        [
          { description: "Four", prompt: "Four" },
          { description: "Five", prompt: "Five" },
        ],
        true,
      ),
      say("Too many."),
      say("ok"),
    ],
    "Job 0": [jobs[0]!.step],
    "Job 1": [jobs[1]!.step],
    "Job 2": [jobs[2]!.step],
  })
  const id = await w.start({ text: "go" })
  expect((await w.events(id)).findLast((e) => e.kind === "tool_result")!.output).toContain("3 are working, so 1 more can start now")
  for (const job of jobs) job.release()
  await expect.poll(() => w.parentCalls().length, { timeout: 5000 }).toBe(4)
  await w.quiet()
})

test("the agent can't use the browser while a subagent holds it", async () => {
  const child = held(say("Looked at the page."))
  const w = world({
    parent: [
      spawn([{ description: "Browse", prompt: "Browse the docs", browser: true }], true),
      use(["browser_snapshot", {}]),
      say("Waiting for the browser."),
      say("ok"),
    ],
    "Browse the docs": [child.step],
  })
  const id = await w.start({ text: "browse", entryMode: "direct_execution" })
  const [run] = await w.runs(id)
  expect(run).toMatchObject({ browser: true })
  expect(toolsOf(w.childCalls("Browse the docs")[0]!)).toContain("browser_snapshot")
  expect((await w.events(id)).findLast((e) => e.kind === "tool_result")!.output).toContain(`in use by subagent ${run!.id}`)
  child.release()
  await w.quiet()
})

test("after a restart, subagents that were working are marked as stopped and the session says so", async () => {
  const child = held(say("never seen"))
  const w = world({ parent: [spawn([{ description: "Job", prompt: "Job" }], true), say("Started.")], Job: [child.step] })
  const id = await w.start({ text: "go" })
  w.ctx.runtime.subagents.clear()
  recoverSessions(w.ctx)
  expect(w.all()[0]).toMatchObject({ status: "interrupted", error: "daemon_restarted", delivered_at: expect.any(String) })
  expect((await w.events(id)).at(-1)!.text).toContain("stopped 1 subagent")
  child.release()
})

test("an operator lists a session's subagents and stops the background ones from the command line", async () => {
  const child = held(say("never seen"))
  const w = world({ parent: [spawn([{ description: "Index the repo", prompt: "Index" }], true), say("Started.")], Index: [child.step] })
  const id = await w.start({ text: "go" })
  const cli = (path: string, body: object) =>
    createCliApp(w.ctx).request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  const { runs } = (await (await cli("/session/subagents", { sessionId: id })).json()) as { runs: SubagentRun[] }
  expect(runs).toMatchObject([{ description: "Index the repo", status: "running", executionMode: "background" }])
  expect(await (await cli("/session/subagent-cancel", { sessionId: id, runIds: null })).json()).toEqual({ cancelled: [runs[0]!.id], notRunning: [] })
  child.release()
  await w.quiet()
  expect(w.all()[0]).toMatchObject({ status: "cancelled", error: "cancelled_by_user" })
  expect((await cli("/session/subagents", { sessionId: "nope" })).status).toBe(404)
})

test("an explore subagent's prompt omits Bash and the subagent tool clarifies data sources are Plan-only", async () => {
  const w = world({
    parent: [
      spawn([
        { description: "Inspect code", prompt: "Check auth", agent: "explore" },
        { description: "Run checks", prompt: "Run tests", agent: "general" },
      ]),
      say("done"),
    ],
    "Check auth": [say("Found auth.")],
    "Run tests": [say("Tests pass.")],
  })
  await w.start({ text: "check the repo", entryMode: "direct_execution" })
  await w.quiet()

  const explorePrompt = w.childCalls("Check auth")[0]!.system
  const generalPrompt = w.childCalls("Run tests")[0]!.system
  expect(explorePrompt).not.toContain("Bash")
  expect(generalPrompt).toContain("Bash")

  const subagentTool = w.parentCalls()[0]!.tools?.find((t) => t.name === "subagent")
  expect(subagentTool?.description).toMatch(/Plan mode.*data sources/i)
})
