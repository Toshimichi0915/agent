import { existsSync } from "node:fs"
import { expect, test } from "vitest"

import { markWorkspaceMutated } from "../src/daemon/core/sessions.ts"
import type { ExecMethods } from "../src/shared/exec.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { engineWorld, PLAN, say, toolNames, use, view } from "./engine-helpers.ts"
import { envCredential, notificationsOf } from "./helpers.ts"

const toolResults = (message: { content: unknown }) =>
  (message.content as { type: string; callId?: string; content?: { text: string }[]; isError?: boolean }[]).filter((b) => b.type === "tool_result")

test("a question in Plan mode boots a Plan VM, answers once and waits for the next message", async () => {
  const w = engineWorld([say("The answer is 42.")])
  const id = await w.start({ text: "What is the answer?\nPlease be brief." })

  expect(w.row(id)).toMatchObject({
    status: "waiting",
    mode: "plan",
    title: "What is the answer?",
    usage_usd: 0.01,
    current_actor_user_id: w.alice.id,
  })
  expect(await w.events(id)).toEqual([
    { kind: "workspace_context_snapshot", snapshot: expect.objectContaining({ actorUserId: w.alice.id, cwd: "", instructions: [], skills: [] }) },
    { kind: "user_msg", text: "What is the answer?\nPlease be brief.", userId: w.alice.id, attachmentIds: [] },
    { kind: "assistant_msg", text: "The answer is 42." },
  ])
  expect(w.vms).toHaveLength(1)
  expect(w.vms[0]!.spec).toMatchObject({ kind: "plan", egress: undefined })
  expect(w.vms[0]!.spec.share).toMatch(new RegExp(`${w.teamWs}$`))
  expect(w.llm.calls[0]!.system).toContain("PLAN mode")
  expect(w.llm.calls[0]!.system).toContain("In EXECUTION mode, changes under /workspace are real and persist")
  expect(w.llm.calls[0]!.system).toContain("Everything outside /workspace and /cache")
  expect(w.llm.calls[0]!.system).toContain("Put reusable virtualenvs, packages and tools under /workspace")
  expect(toolNames(w.llm.calls[0]!)).toEqual(expect.arrayContaining(["Read", "Bash", "data_source_search", "web_fetch", "submit_plan"]))
  expect(toolNames(w.llm.calls[0]!)).not.toContain("Write")
  expect(notificationsOf(w.ctx, w.alice.id).map((n) => n.event_type)).toEqual(["turn_completed"])
  expect(w.ctx.db.get<{ usd: number }>("SELECT usd FROM usage_daily WHERE bucket = ?", `workspace:${w.teamWs}`)!.usd).toBeCloseTo(0.01)
  expect(w.ctx.db.get<{ body: string }>("SELECT body FROM data_source_documents WHERE doc_id = ?", id)!.body).toContain("The answer is 42.")

  const snapshot = await w.api.json<Snapshot>("GET", "/api/snapshot")
  expect(view(snapshot.sessions, id)).toMatchObject({ status: "waiting", vmWarm: true, clean: true, queueReason: null })
  expect((await client(w.ctx, w.carol)("GET", `/api/sessions/${id}`)).status).toBe(404)
})

test("tool calls run one after another in the guest and their results go back to the model", async () => {
  const w = engineWorld([use(["Read", { path: "a.ts" }], ["LS", {}]), say("Done.")], {
    read: () => ({ content: "1\tconst a = 1", totalLines: 1, uploads: [] }),
    ls: () => ({ entries: [{ name: "a.ts", type: "file", size: 12 }], truncated: false, uploads: [] }),
  })
  const id = await w.start({ text: "look around" })

  expect(w.vms[0]!.calls.map((c) => c.method)).toEqual(["read", "ls"])
  const events = await w.events(id)
  expect(events.map((e) => e.kind)).toEqual([
    "workspace_context_snapshot",
    "user_msg",
    "assistant_msg",
    "tool_call",
    "tool_call",
    "tool_result",
    "tool_result",
    "assistant_msg",
  ])
  expect(events[5]).toMatchObject({ name: "Read", output: "1\tconst a = 1", isError: false })
  expect(events[6]).toMatchObject({ name: "LS", output: "a.ts (12 bytes)" })
  const second = w.llm.calls[1]!.messages
  expect(second.map((m) => m.role)).toEqual(["user", "assistant", "user"])
  expect(toolResults(second[2]!).map((r) => r.content![0]!.text)).toEqual(["1\tconst a = 1", "a.ts (12 bytes)"])
  expect(w.row(id)).toMatchObject({ status: "waiting", workspace_read: 1 })
})

test("a failing or unknown tool becomes an error result instead of ending the turn", async () => {
  const w = engineWorld([use(["Read", { path: "missing" }], ["Nope", {}], ["Read", { offset: "x" }]), say("ok")], {
    read: () => {
      throw new Error("ENOENT: no such file")
    },
  })
  const id = await w.start({ text: "go" })
  const results = (await w.events(id)).filter((e) => e.kind === "tool_result")
  expect(results.map((r) => [r.isError, r.output])).toEqual([
    [true, "ENOENT: no such file"],
    [true, 'There is no tool named "Nope".'],
    [true, expect.stringContaining("Invalid arguments")],
  ])
  expect(w.row(id).status).toBe("waiting")
})

test("submit_plan pauses for approval, destroys the Plan VM and skips the calls after it", async () => {
  const w = engineWorld([use(["submit_plan", { markdown: PLAN }], ["LS", {}])])
  const id = await w.start({ text: "fix it" })

  expect(w.row(id).status).toBe("awaiting_approval")
  expect(w.vms[0]!.destroyed).toBe(true)
  expect(JSON.parse(w.pending(id)!.payload)).toMatchObject({ planMd: PLAN, credentialIds: [], mcpServerIds: [] })
  expect((await w.events(id)).filter((e) => e.kind === "tool_result")).toEqual([
    expect.objectContaining({ name: "LS", output: expect.stringMatching(/^Not run: the turn paused/), synthetic: true }),
  ])
  expect(notificationsOf(w.ctx, w.alice.id).map((n) => n.event_type)).toContain("plan_approval_needed")
  expect(await status(w.api.json("POST", `/api/sessions/${id}/messages`, { text: "hello?" }))).toBe(409)
})

test("an approved plan starts a fresh Execution transcript with the approved credentials and nothing else", async () => {
  const w = engineWorld([], {
    bash: () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      output: "token is deploy-TOKEN-secret-value and ZGVwbG95LVRPS0VOLXNlY3JldC12YWx1ZQ",
      omittedBytes: 0,
    }),
  })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  w.llm.script.push(use(["submit_plan", { markdown: PLAN, credentials: ["deploy"] }]))
  const id = await w.start({ text: "the PRIVATE detail is 1234" })
  expect(await status(w.api.json("POST", `/api/approvals/${w.pending(id)!.id}/decide`, { decision: "approve", credentialIds: ["cred_other"] }))).toBe(400)

  w.llm.script.push(use(["Bash", { command: "echo $TOKEN" }]), say("Deployed."))
  await w.decide(id, { decision: "approve", planMd: `${PLAN}\n(edited)` })

  expect(w.row(id)).toMatchObject({
    status: "waiting",
    mode: "execution",
    approved_plan_md: `${PLAN}\n(edited)`,
    approved_credential_ids: JSON.stringify([credential]),
  })
  expect(w.vms.map((vm) => vm.spec.kind)).toEqual(["plan", "execution"])
  expect(w.vms[1]!.spec.egress).toBeDefined()
  expect(w.vms[1]!.calls[0]).toEqual({
    method: "secrets",
    params: { env: { [credential]: [{ key: "TOKEN", value: "deploy-TOKEN-secret-value" }] }, storage: {} },
  })
  expect(w.vms[1]!.calls.map((c) => c.method)).toEqual(["secrets", "bash"])

  const execution = w.llm.calls[1]!
  expect(execution.system).toContain("EXECUTION mode")
  expect(execution.system).toContain("Everything outside /workspace and /cache")
  expect(execution.system).toContain("Put reusable virtualenvs, packages and tools under /workspace")
  expect(JSON.stringify(execution.messages)).not.toContain("PRIVATE detail")
  expect(JSON.stringify(execution.messages[0])).toContain("(edited)")
  expect(toolNames(execution)).toEqual(expect.arrayContaining(["Write", "Edit", "browser_navigate", "request_credential"]))
  expect(toolNames(execution)).not.toContain("data_source_search")

  const events = await w.events(id)
  expect(events.find((e) => e.name === "submit_plan" && e.kind === "tool_result")).toMatchObject({ output: "Plan approved." })
  expect(events.find((e) => e.kind === "mode_transition")).toMatchObject({ from: "plan", to: "execution", phaseReset: true })
  expect(events.find((e) => e.name === "Bash" && e.kind === "tool_result")!.output).toBe("token is [REDACTED:TOKEN] and [REDACTED:TOKEN]\n[exit code 0]")
  expect(JSON.stringify(w.llm.calls[2]!.messages)).not.toContain("secret-value")
})

test("rejecting a plan closes submit_plan and hands the reason to the agent as the user's message", async () => {
  const w = engineWorld([use(["submit_plan", { markdown: PLAN }])])
  const id = await w.start({ text: "fix it" })
  expect(await status(w.api.json("POST", `/api/approvals/${w.pending(id)!.id}/decide`, { decision: "reject" }))).toBe(400)
  expect(await status(client(w.ctx, w.carol).json("POST", `/api/approvals/${w.pending(id)!.id}/decide`, { decision: "reject", reason: "no" }))).toBe(404)

  expect(await status(client(w.ctx, w.bob).json("POST", `/api/approvals/${w.pending(id)!.id}/decide`, { decision: "reject", reason: "no" }))).toBe(403)
  w.ctx.db.run("UPDATE workspaces SET approval_policy = 'any_member' WHERE id = ?", w.teamWs)

  w.llm.script.push(say("Revised."))
  await w.decide(id, { decision: "reject", reason: "Also cover b.ts" }, w.bob)

  expect(w.row(id)).toMatchObject({ status: "waiting", mode: "plan", current_actor_user_id: w.alice.id })
  const tail = (await w.events(id)).slice(-3)
  expect(tail).toEqual([
    expect.objectContaining({ kind: "tool_result", name: "submit_plan", output: "Plan rejected by user", isError: true }),
    { kind: "user_msg", text: "Also cover b.ts", userId: w.bob.id },
    { kind: "assistant_msg", text: "Revised." },
  ])
  const last = w.llm.calls[1]!.messages.at(-1)!
  expect(toolResults(last)).toHaveLength(1)
  expect(JSON.stringify(last.content)).toContain("Also cover b.ts")
  expect(w.vms.map((vm) => vm.spec.kind)).toEqual(["plan", "plan"])
})

test("a plan must have the required sections, fit in 32 KB and name credentials that exist", async () => {
  const w = engineWorld([
    use(["submit_plan", { markdown: "just do it" }]),
    use(["submit_plan", { markdown: PLAN + "x".repeat(33 * 1024) }]),
    use(["submit_plan", { markdown: PLAN, credentials: ["nope"] }]),
    say("giving up"),
  ])
  const id = await w.start({ text: "fix it" })
  const outputs = (await w.events(id)).filter((e) => e.kind === "tool_result").map((e) => e.output)
  expect(outputs[0]).toContain("Summary, Actions, Declassified Facts, Requested Credentials & MCP Servers")
  expect(outputs[1]).toContain("32 KB")
  expect(outputs[2]).toContain('no credential named "nope"')
  expect(w.pending(id)).toBeUndefined()
})

test("Interrupt stops the running tool, closes its call, marks the call behind it as never started and drops the late result", async () => {
  let release: (result: ExecMethods["bash"]["result"]) => void = () => {}
  let cancelled = false
  const w = engineWorld([use(["Bash", { command: "sleep 100" }], ["Bash", { command: "./publish.sh" }])], {
    bash: (_params, signal) =>
      new Promise((resolve, reject) => {
        release = resolve
        signal!.addEventListener("abort", () => ((cancelled = true), reject(new Error("cancelled"))))
      }),
  })
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "wait" })
  await expect.poll(() => w.vms[0]?.calls.length).toBe(1)
  expect(w.row(id).status).toBe("running")

  await w.api.json("POST", `/api/sessions/${id}/interrupt`)
  release({ exitCode: 0, signal: null, timedOut: false, output: "late", omittedBytes: 0 })
  await w.idle()

  expect(cancelled).toBe(true)
  expect(w.row(id).status).toBe("waiting")
  expect((await w.events(id)).filter((e) => e.kind === "tool_result")).toEqual([
    expect.objectContaining({ name: "Bash", output: "interrupted", synthetic: true }),
    expect.objectContaining({ name: "Bash", output: "skipped: the turn stopped before this call started", synthetic: true }),
  ])
  expect(notificationsOf(w.ctx, w.alice.id)).toEqual([])
  expect(await status(w.api.json("POST", `/api/sessions/${id}/interrupt`))).toBe(409)

  w.llm.script.push(say("Back."))
  await w.send(id, "continue")
  expect(w.row(id).status).toBe("waiting")
  expect(w.vms).toHaveLength(1)
})

test("a clean Plan session can enter Execution in one click and keeps its transcript", async () => {
  const w = engineWorld([say("Looks simple.")])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const id = await w.start({ text: "can you rename a to b?" })

  await w.api.json("POST", `/api/sessions/${id}/enter-execution`, { credentialIds: [credential] })
  expect(w.row(id)).toMatchObject({ status: "waiting", mode: "execution", approved_credential_ids: JSON.stringify([credential]) })
  expect(w.vms[0]!.destroyed).toBe(true)
  expect(w.vms).toHaveLength(1)

  w.llm.script.push(say("Renamed."))
  await w.send(id, "go ahead")
  expect(w.vms.map((vm) => vm.spec.kind)).toEqual(["plan", "execution"])
  expect(JSON.stringify(w.llm.calls[1]!.messages)).toContain("can you rename a to b?")
  expect((await w.events(id)).find((e) => e.kind === "mode_transition")).toMatchObject({ phaseReset: false, to: "execution" })
})

test("one-click Execution is refused once the session has read untrusted content", async () => {
  const w = engineWorld([say("ok")])
  const id = await w.start({ text: "hi" })
  w.ctx.db.run(
    "INSERT INTO session_accesses (session_id, source_kind, source_ref, confidentiality, integrity, first_seen) VALUES (?, 'web', 'example.com', 'PUBLIC', 'TAINTED', '')",
    id,
  )
  const error = await w.api.json("POST", `/api/sessions/${id}/enter-execution`, {}).catch((e: Error) => e.message)
  expect(error).toContain("needs an approved plan")
  expect(w.row(id).mode).toBe("plan")
  expect(view((await w.api.json<Snapshot>("GET", "/api/snapshot")).sessions, id).clean).toBe(false)
})

test("Direct Execution starts in Execution with the chosen credentials and refuses env collisions", async () => {
  const w = engineWorld([say("Done.")])
  const one = envCredential(w.ctx, w.alice, `group:${w.team}`, "one")
  const two = envCredential(w.ctx, w.alice, `group:${w.team}`, "two")
  w.enable("credential", one)
  w.enable("credential", two)
  expect(
    await status(w.api.json("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "go", entryMode: "direct_execution", credentialIds: [one, two] })),
  ).toBe(409)
  expect(await status(w.api.json("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "go", credentialIds: [one] }))).toBe(400)

  const id = await w.start({ text: "go", entryMode: "direct_execution", credentialIds: [one] })
  expect(w.row(id)).toMatchObject({ status: "waiting", mode: "execution", entry_mode: "direct_execution", approved_credential_ids: JSON.stringify([one]) })
  expect(w.vms[0]!.spec.kind).toBe("execution")
  expect(toolNames(w.llm.calls[0]!)).not.toContain("submit_plan")
})

test("the agent can ask for a credential; approval makes it available and the turn continues", async () => {
  const w = engineWorld([], { bash: () => ({ exitCode: 0, signal: null, timedOut: false, output: "", omittedBytes: 0 }) })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  w.llm.script.push(use(["request_credential", { name: "deploy", reason: "need to push" }]))
  const id = await w.start({ text: "go", entryMode: "direct_execution" })
  expect(w.row(id).status).toBe("awaiting_approval")
  expect(w.pending(id)).toMatchObject({ kind: "add_credential" })
  expect(w.vms[0]!.destroyed).toBe(false)

  w.llm.script.push(use(["Bash", { command: "deploy" }]), say("Pushed."))
  await w.decide(id, { decision: "approve" })
  expect(w.row(id)).toMatchObject({ status: "waiting", approved_credential_ids: JSON.stringify([credential]) })
  expect(w.vms).toHaveLength(1)
  expect(w.vms[0]!.calls.map((c) => c.method)).toEqual(["secrets", "bash"])
  expect((await w.events(id)).find((e) => e.name === "request_credential" && e.kind === "tool_result")!.output).toContain('"deploy" is now available')
})

test("an approved rollback request returns to a fresh Plan transcript and marks the session untrusted", async () => {
  const w = engineWorld([use(["request_plan_rollback", { reason: "the plan is wrong" }])])
  const id = await w.start({ text: "original request", entryMode: "direct_execution" })
  w.llm.script.push(say("Replanning."))
  await w.decide(id, { decision: "approve" })

  expect(w.row(id)).toMatchObject({ status: "waiting", mode: "plan", approved_credential_ids: "[]" })
  expect(w.vms.map((vm) => [vm.spec.kind, vm.destroyed])).toEqual([
    ["execution", true],
    ["plan", false],
  ])
  const replay = JSON.stringify(w.llm.calls[1]!.messages)
  expect(replay).toContain("original request")
  expect(replay).toContain("the plan is wrong")
  expect(replay).not.toContain("request_plan_rollback")
  expect((await w.detail(id)).accesses).toEqual([expect.objectContaining({ kind: "rollback", ref: "agent", confidentiality: "PUBLIC", integrity: "TAINTED" })])
  expect(await status(w.api.json("POST", `/api/sessions/${id}/enter-execution`, {}))).toBe(409)
})

test("Console actions on a waiting Execution session apply at once without booting anything", async () => {
  const w = engineWorld([say("Ready.")], { bash: () => ({ exitCode: 0, signal: null, timedOut: false, output: "", omittedBytes: 0 }) })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const id = await w.start({ text: "go", entryMode: "direct_execution" })

  await client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/credentials`, { credentialId: credential })
  expect(w.row(id)).toMatchObject({ status: "waiting", approved_credential_ids: JSON.stringify([credential]), current_actor_user_id: w.bob.id })
  expect(await status(w.api.json("POST", `/api/sessions/${id}/credentials`, { credentialId: credential }))).toBe(409)
  expect(w.vms[0]!.calls).toEqual([])

  w.llm.script.push(use(["Bash", { command: "deploy" }]), say("ok"))
  await w.send(id, "deploy now")
  expect(w.vms[0]!.calls.map((c) => c.method)).toEqual(["secrets", "bash"])

  await w.api.json("POST", `/api/sessions/${id}/rollback`)
  expect(w.row(id)).toMatchObject({ status: "waiting", mode: "plan", approved_credential_ids: "[]" })
  expect(w.vms[0]!.destroyed).toBe(true)
  expect((await w.detail(id)).accesses).toEqual([
    expect.objectContaining({ kind: "rollback", ref: "privileged", confidentiality: "PRIVATE", integrity: "CLEAN" }),
  ])
  expect((await w.events(id)).at(-1)).toMatchObject({ kind: "mode_transition", to: "plan", userId: w.alice.id })
  expect(w.vms).toHaveLength(1)
})

test("going back to Plan after Execution work with access keeps the new Plan phase's web lookups checked; without access it does not", async () => {
  const w = engineWorld([say("Ready.")])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const withAccess = await w.start({ text: "go", entryMode: "direct_execution", credentialIds: [credential] })
  w.llm.script.push(say("Ready."))
  const without = await w.start({ text: "go", entryMode: "direct_execution" })

  for (const id of [withAccess, without]) await w.api.json("POST", `/api/sessions/${id}/rollback`)
  const safety = async (id: string) => view((await w.api.json<Snapshot>("GET", "/api/snapshot")).sessions, id)
  expect(await safety(withAccess)).toMatchObject({ mode: "plan", safety: "on", safetyReasons: ["earlier_access"], clean: false })
  expect(await safety(without)).toMatchObject({ mode: "plan", safety: "off", clean: true })
  expect((await w.detail(without)).accesses).toEqual([])

  w.llm.script.push(use(["web_fetch", { url: "http://10.0.0.5/elsewhere" }]), say("checked"))
  await w.send(withAccess, "look it up")
  expect(w.llm.safety.map((call) => call.role)).toEqual(["classifier_stage1"])
})

test("an agent that asks to go back to Plan after Execution work with access leaves the session marked private and untrusted", async () => {
  const w = engineWorld([use(["request_plan_rollback", { reason: "the plan is wrong" }])])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const id = await w.start({ text: "go", entryMode: "direct_execution", credentialIds: [credential] })
  w.llm.script.push(say("Replanning."))
  await w.decide(id, { decision: "approve" })
  expect((await w.detail(id)).accesses).toEqual([
    expect.objectContaining({
      kind: "rollback",
      ref: "agent",
      label: "The agent's reason for going back to Plan mode",
      confidentiality: "PUBLIC",
      integrity: "TAINTED",
    }),
    expect.objectContaining({
      kind: "rollback",
      ref: "privileged",
      label: "Earlier Execution work with credentials, connectors or internal network access",
      confidentiality: "PRIVATE",
      integrity: "CLEAN",
    }),
  ])
})

test("sessions wait for a VM slot and take over the least recently used idle VM", async () => {
  const w = engineWorld([say("one"), say("two")])
  w.ctx.config.vm.max_concurrent = 1
  const first = await w.start({ text: "first" })
  const second = await w.start({ text: "second" })
  expect(w.row(second).status).toBe("waiting")
  expect(w.vms.map((vm) => vm.destroyed)).toEqual([true, false])
  expect(w.row(first).status).toBe("waiting")
})

test("a session queued behind a busy VM starts when the slot frees up", async () => {
  let release = () => {}
  const w = engineWorld([() => new Promise((resolve) => (release = () => resolve(say("one")))), say("two")])
  w.ctx.config.vm.max_concurrent = 1
  const { id: first } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "first" })
  await expect.poll(() => w.row(first).status).toBe("running")
  const { id: second } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "second" })
  await expect
    .poll(
      () => view((w.ctx.runtime.queueReasons.size ? [{ id: second, queueReason: w.ctx.runtime.queueReasons.get(second) }] : []) as never, second)?.queueReason,
    )
    .toBe("waiting for VM slot")
  expect(w.row(second).status).toBe("queued")

  release()
  await expect.poll(() => w.row(second).status).toBe("waiting")
  expect(w.row(first).status).toBe("waiting")
})

test("a Plan VM that predates a workspace change is replaced before the next turn", async () => {
  const w = engineWorld([say("one"), say("two")])
  const id = await w.start({ text: "first" })
  markWorkspaceMutated(w.ctx, w.teamWs)
  expect(w.vms[0]!.destroyed).toBe(true)
  await w.send(id, "again")
  expect(w.vms).toHaveLength(2)
})

test("the context is compacted automatically near the 1M default limit while preserving the cached prefix and opaque thinking", async () => {
  const withThinking = {
    ...use(["LS", {}]),
    content: [
      { type: "opaque" as const, source: "anthropic:anthropic:claude-opus-5-5", data: { type: "thinking", thinking: "plan", signature: "sig_1" } },
      ...use(["LS", {}]).content,
    ],
  }
  const w = engineWorld([withThinking, say("SUMMARY: listed files"), say("All done.")], { ls: () => ({ entries: [], truncated: false, uploads: [] }) })
  const scripted = w.ctx.llm
  w.ctx.llm = async (call) => {
    const reply = await scripted(call)
    return w.llm.calls.length === 1 ? { ...reply, tokensIn: 850_000 } : reply
  }
  const id = await w.start({ text: "a very long story" })

  const events = await w.events(id)
  expect(events.map((e) => e.kind)).toEqual([
    "workspace_context_snapshot",
    "user_msg",
    "assistant_msg",
    "tool_call",
    "tool_result",
    "context_compaction",
    "assistant_msg",
  ])
  expect(events[5]).toMatchObject({ summary: "SUMMARY: listed files", trigger: "auto" })
  expect(w.llm.calls[1]!.toolChoice).toBeUndefined()
  expect(w.llm.calls[1]!.cacheUpTo).toBe(1)
  expect(w.llm.calls[1]!.messages[1]!.content.some((block) => block.type === "opaque")).toBe(true)
  expect(JSON.stringify(w.llm.calls[1]!.messages.at(-1))).toContain("being compacted")
  const after = w.llm.calls[2]!.messages
  expect(after).toHaveLength(1)
  expect(JSON.stringify(after)).toContain("SUMMARY: listed files")
  expect(JSON.stringify(after)).not.toContain("a very long story")
  expect(w.row(id)).toMatchObject({ usage_usd: 0.03 })

  const smaller = engineWorld([use(["LS", {}]), say("No compaction needed.")], { ls: () => ({ entries: [], truncated: false, uploads: [] }) })
  const scriptedSmaller = smaller.ctx.llm
  smaller.ctx.llm = async (call) => {
    const reply = await scriptedSmaller(call)
    return smaller.llm.calls.length === 1 ? { ...reply, tokensIn: 170_000 } : reply
  }
  const id2 = await smaller.start({ text: "under default 1M window" })
  expect((await smaller.events(id2)).map((e) => e.kind)).not.toContain("context_compaction")
})

test("if the model calls a tool during compaction, compaction retries once with toolChoice none and charges both replies", async () => {
  const w = engineWorld([use(["LS", {}]), use(["LS", {}]), say("SUMMARY: clean summary"), say("Finished.")], {
    ls: () => ({ entries: [], truncated: false, uploads: [] }),
  })
  const scripted = w.ctx.llm
  w.ctx.llm = async (call) => {
    const reply = await scripted(call)
    return w.llm.calls.length === 1 ? { ...reply, tokensIn: 850_000 } : reply
  }
  const id = await w.start({ text: "start" })
  const events = await w.events(id)
  expect(events.map((e) => e.kind)).toEqual([
    "workspace_context_snapshot",
    "user_msg",
    "assistant_msg",
    "tool_call",
    "tool_result",
    "context_compaction",
    "assistant_msg",
  ])
  expect(w.llm.calls[1]!.toolChoice).toBeUndefined()
  expect(w.llm.calls[2]!.toolChoice).toBe("none")
  expect(w.llm.calls[2]!.cacheUpTo).toBe(0)
  expect(w.row(id).usage_usd).toBeCloseTo(0.04)
})

test("when a provider's real context limit is smaller than the default 1M, overflow compaction shrinks the history until it fits", async () => {
  const big = Array.from({ length: 200 }, (_, i) => `     ${i + 1}\tentry line with repeated payload content ${"x".repeat(60)}`).join("\n")
  const w = engineWorld(
    [
      use(["Read", { path: "a.txt" }], ["Read", { path: "b.txt" }], ["Read", { path: "c.txt" }], ["Read", { path: "d.txt" }]),
      say("SUMMARY: read files"),
      say("Done."),
    ],
    {
      read: () => ({ content: big, totalLines: 200, uploads: [] }),
    },
  )
  const scripted = w.ctx.llm
  w.ctx.llm = async (call) => {
    const approx = Math.ceil(JSON.stringify(call.messages).length / 4)
    if (call.role === "agent" && approx > 15_000) throw new Error(`400 prompt is too long: ${approx} tokens > 15000 maximum`)
    return scripted(call)
  }
  const id = await w.start({ text: "read all four files" })
  const events = await w.events(id)
  expect(events.map((e) => e.kind)).toContain("context_compaction")
  expect(events.at(-1)).toMatchObject({ kind: "assistant_msg", text: "Done." })
})

test("Compact context works on a waiting session without booting a VM", async () => {
  const w = engineWorld([say("first answer"), say("SUMMARY"), say("second answer")])
  const id = await w.start({ text: "hello" })
  w.ctx.runtime.evictSessionVm(id)
  await w.api.json("POST", `/api/sessions/${id}/compact`)
  expect(w.vms).toHaveLength(1)
  expect(w.row(id).status).toBe("waiting")
  expect((await w.events(id)).at(-1)).toMatchObject({ kind: "context_compaction", summary: "SUMMARY", trigger: "manual" })
  await w.send(id, "next")
  expect(JSON.stringify(w.llm.calls[2]!.messages)).not.toContain("first answer")
})

test("a reply cut off at the output limit drops its tool calls and lets the model continue", async () => {
  const cut = { ...use(["Write", { path: "a", content: "half" }]), stopReason: "max_tokens" as const }
  const w = engineWorld([cut, say("continued")])
  const id = await w.start({ text: "write", entryMode: "direct_execution" })
  const events = await w.events(id)
  expect(events.map((e) => e.kind)).toEqual(["workspace_context_snapshot", "user_msg", "assistant_msg", "system_notice", "assistant_msg"])
  expect(w.vms[0]!.calls).toEqual([])
  expect(JSON.stringify(w.llm.calls[1]!.messages.at(-1))).toContain("Your reply was cut off")
  expect(events[3]!.text).toBe("The agent's reply reached the output limit and was cut off. It carries on from there in smaller steps.")
})

test("a failed model request pauses an interactive session with an explanation", async () => {
  const w = engineWorld([
    () => {
      throw new Error("overloaded")
    },
  ])
  const id = await w.start({ text: "hi" })
  expect(w.row(id).status).toBe("waiting")
  expect((await w.events(id)).at(-1)).toMatchObject({ kind: "system_notice", text: "The model request failed: overloaded" })
})

test("spending limits stop a turn before the next model call", async () => {
  const w = engineWorld([use(["LS", {}]), say("never")], { ls: () => ({ entries: [], truncated: false, uploads: [] }) })
  w.ctx.db.run("UPDATE workspaces SET default_session_usd = 0.01 WHERE id = ?", w.teamWs)
  const id = await w.start({ text: "hi" })
  expect(w.row(id)).toMatchObject({ status: "waiting" })
  expect(w.llm.calls.filter((call) => call.role === "agent")).toHaveLength(1)
  expect((await w.events(id)).at(-1)).toMatchObject({
    kind: "system_notice",
    text: "This session has used up its budget. Add budget to continue.",
    limit: "budget_usd",
  })
  expect(notificationsOf(w.ctx, w.alice.id).map((n) => n.event_type)).toEqual(["budget_or_timeout_reached"])
  expect(await status(w.api.json("POST", `/api/sessions/${id}/messages`, { text: "more" }))).toBe(409)
})

test("a credential that can't be delivered stops the turn and discards the VM", async () => {
  const w = engineWorld([use(["Bash", { command: "deploy" }])], {
    secrets: () => {
      throw new Error("channel closed")
    },
  })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const id = await w.start({ text: "go", entryMode: "direct_execution", credentialIds: [credential] })
  expect(w.row(id).status).toBe("waiting")
  expect(w.vms[0]!.destroyed).toBe(true)
  const events = await w.events(id)
  expect(events.at(-2)).toMatchObject({ kind: "tool_result", output: "interrupted" })
  expect(events.at(-1)).toMatchObject({
    kind: "system_notice",
    text: "The session's credentials could not be delivered to its sandbox, so the agent was stopped. Send a message to try again.",
  })
})

test("screenshots are stored as session images and served only to members", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")
  const w = engineWorld([use(["browser_screenshot", {}]), say("See above.")], {
    browser: () => ({ text: "Example Domain", url: "https://example.com/", png: png.toString("base64") }),
  })
  const id = await w.start({ text: "show me", entryMode: "direct_execution" })
  const result = (await w.events(id)).find((e) => e.kind === "tool_result")!
  expect(result.image).toMatchObject({ mimeType: "image/png" })
  const res = await w.api("GET", `/api/sessions/${id}/blobs/${result.image!.blobId}`)
  expect(res.headers.get("content-type")).toBe("image/png")
  expect(Buffer.from(await res.arrayBuffer())).toEqual(png)
  expect((await client(w.ctx, w.carol)("GET", `/api/sessions/${id}/blobs/${result.image!.blobId}`)).status).toBe(404)
  expect((await w.api("GET", `/api/sessions/${id}/blobs/..%2F..%2Fhortus.db`)).status).toBe(404)
  expect(JSON.stringify(w.llm.calls[1]!.messages.at(-1))).toContain('"type":"image"')
  expect((await w.detail(id)).accesses).toEqual([expect.objectContaining({ kind: "browser", ref: "example.com", integrity: "TAINTED" })])
  expect(existsSync(w.ctx.paths.sessionBlobs)).toBe(true)
})

test("closing, aborting and renaming follow the session's state", async () => {
  const w = engineWorld([say("hi"), say("hi")])
  const id = await w.start({ text: "hello" })
  await w.api.json("PATCH", `/api/sessions/${id}`, { title: "  Renamed  " })
  expect(w.row(id).title).toBe("Renamed")
  await w.api.json("POST", `/api/sessions/${id}/close`)
  expect(w.row(id)).toMatchObject({ status: "done" })
  expect(w.vms[0]!.destroyed).toBe(true)
  expect(await status(w.api.json("POST", `/api/sessions/${id}/messages`, { text: "more" }))).toBe(409)
  expect(await status(w.api.json("POST", `/api/sessions/${id}/abort`))).toBe(409)

  const other = await w.start({ text: "hello" })
  await client(w.ctx, w.bob).json("POST", `/api/sessions/${other}/abort`)
  expect(w.row(other)).toMatchObject({ status: "aborted", error: null })
})

test("a request the provider calls too long is compacted and retried once instead of failing or looping", async () => {
  const tooLong = (w: ReturnType<typeof engineWorld>, times: number) => {
    const scripted = w.ctx.llm
    let refused = 0
    w.ctx.llm = async (call) => {
      const compacting = JSON.stringify(call.messages.at(-1) ?? "").includes("Your context is being compacted")
      if (call.role === "agent" && !compacting && refused++ < times) throw new Error("400 prompt is too long: 210000 tokens > 200000 maximum")
      return scripted(call)
    }
  }
  const once = engineWorld([say("SUMMARY: earlier work"), say("Carrying on.")])
  tooLong(once, 1)
  const recovered = await once.start({ text: "hello" })
  expect((await once.events(recovered)).map((e) => e.kind)).toEqual(["workspace_context_snapshot", "user_msg", "context_compaction", "assistant_msg"])

  const always = engineWorld([say("SUMMARY: earlier work")])
  tooLong(always, Infinity)
  const stuck = await always.start({ text: "hello" })
  expect((await always.events(stuck)).at(-1)).toMatchObject({ kind: "system_notice", text: expect.stringContaining("prompt is too long") })
  expect(always.llm.calls).toHaveLength(1)
  expect(always.row(stuck).status).toBe("waiting")
})
