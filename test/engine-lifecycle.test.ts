import { expect, test } from "vitest"

import { removeGroupMember } from "../src/daemon/core/groups.ts"
import { appendEvent, getSession, queueTurn } from "../src/daemon/core/sessions.ts"
import { sweepIdleVms } from "../src/daemon/engine/vms.ts"
import type { LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"
import { addSession, notificationsOf } from "./helpers.ts"

function held() {
  let release: (reply: LlmReply) => void = () => {}
  const reply = new Promise<LlmReply>((resolve) => (release = resolve))
  return { script: () => reply, release: (r: LlmReply) => release(r) }
}

test("after the agent is stopped, the next message starts a new run and messages that were still waiting are not sent", async () => {
  const first = held()
  const w = engineWorld([first.script, say("Second answer.")])
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "first" })
  await expect.poll(() => w.llm.calls.length).toBe(1)
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "too early" })

  await w.api.json("POST", `/api/sessions/${id}/interrupt`)
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "second" })
  first.release(say("First answer, too late."))
  await w.idle()

  expect((await w.events(id)).map((e) => [e.kind, e.text])).toEqual([
    ["workspace_context_snapshot", undefined],
    ["user_msg", "first"],
    ["user_msg", "second"],
    ["assistant_msg", "Second answer."],
  ])
  expect(w.row(id)).toMatchObject({ status: "waiting", usage_usd: 0.02 })
})

test("a scheduled run ends as done when the model finishes and as failed when the model can't be reached", async () => {
  const w = engineWorld([say("Nightly report written.")])
  const done = addSession(w.ctx, w.teamWs, { scheduled: true, status: "queued" })
  w.ctx.runtime.dispatch(done)
  await w.idle()
  expect(getSession(w.ctx, done)).toMatchObject({ status: "done", error: null })
  expect(JSON.stringify(w.llm.calls[0]!.messages[0])).toContain("nightly task")
  expect(w.vms[0]!.destroyed).toBe(true)

  w.llm.script.push(() => {
    throw new Error("overloaded")
  })
  const failed = addSession(w.ctx, w.teamWs, { scheduled: true, status: "queued" })
  w.ctx.runtime.dispatch(failed)
  await w.idle()
  expect(getSession(w.ctx, failed)).toMatchObject({ status: "failed", error: "llm_error" })
  expect(notificationsOf(w.ctx, w.alice.id).map((n) => n.event_type)).toEqual(["session_completed", "session_failed"])
})

test("a scheduled Execution run has no tools for asking a person", async () => {
  const w = engineWorld([say("ok")])
  const id = addSession(w.ctx, w.teamWs, { scheduled: true, status: "queued", mode: "execution" })
  w.ctx.runtime.dispatch(id)
  await w.idle()
  const names = w.llm.calls[0]!.tools!.map((tool) => (tool as { name: string }).name)
  expect(names).toContain("Write")
  expect(names).not.toContain("request_credential")
  expect(names).not.toContain("request_plan_rollback")
})

test("losing access to the workspace aborts the run and drops whatever the model says afterwards", async () => {
  const reply = held()
  const w = engineWorld([reply.script])
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "work" })
  await expect.poll(() => w.llm.calls.length).toBe(1)

  removeGroupMember(w.ctx, w.root, w.team, w.alice.id)
  reply.release(use(["Bash", { command: "rm -rf /workspace" }]))
  await w.idle()

  expect(w.row(id).status).toBe("aborted")
  expect(w.vms[0]!.destroyed).toBe(true)
  expect(w.vms[0]!.calls).toEqual([])
  expect(w.ctx.db.all("SELECT kind FROM session_events WHERE session_id = ? AND kind IN ('assistant_msg', 'tool_call')", id)).toEqual([])
  expect(w.row(id).usage_usd).toBe(0.01)
})

test("a chat message is shown to the model with who sent it and where it came from", async () => {
  const w = engineWorld([say("On it.")])
  const id = addSession(w.ctx, w.teamWs, { actor: w.alice, status: "waiting" })
  w.ctx.db.tx(() => {
    appendEvent(w.ctx, getSession(w.ctx, id)!, "trigger_msg", {
      text: "what changed?",
      sourceChannelId: "trg_1",
      confidentiality: "PRIVATE",
      integrity: "TAINTED",
      userId: w.alice.id,
      piFlagged: true,
    })
    queueTurn(w.ctx, id, w.alice.id)
  })
  await w.idle()
  const sent = JSON.stringify(w.llm.calls[0]!.messages)
  expect(sent).toContain("what changed?")
  expect(sent).toContain("Potential prompt injection")
  expect(w.row(id).status).toBe("waiting")
})

test("VMs that sat idle past the timeout are shut down, busy ones are left alone", async () => {
  const busy = held()
  const w = engineWorld([say("idle now"), busy.script])
  const idle = await w.start({ text: "one" })
  const { id: working } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "two" })
  await expect.poll(() => w.llm.calls.length).toBe(2)
  for (const slot of w.ctx.runtime.sessionVms.values()) slot.lastUsed = Date.now() - 2 * w.ctx.config.vm.idle_timeout_min * 60_000

  sweepIdleVms(w.ctx)
  expect(w.vms.map((vm) => vm.destroyed)).toEqual([true, false])
  expect(w.row(idle).status).toBe("waiting")

  busy.release(say("done"))
  await w.idle()
  expect(w.row(working).status).toBe("waiting")
})

test("a VM that died between turns is replaced on the next tool call", async () => {
  const w = engineWorld([say("hello")], { ls: () => ({ entries: [], truncated: false, uploads: [] }) })
  const id = await w.start({ text: "hi" })
  w.vms[0]!.exit()
  await expect.poll(() => w.ctx.runtime.sessionVms.has(id)).toBe(false)

  w.llm.script.push(use(["LS", {}]), say("listed"))
  await w.send(id, "list files")
  expect(w.vms).toHaveLength(2)
  expect(w.vms[1]!.calls.map((c) => c.method)).toEqual(["ls"])
  expect(w.row(id).status).toBe("waiting")
})
