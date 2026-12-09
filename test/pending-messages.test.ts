import { expect, test } from "vitest"

import { createUpload } from "../src/daemon/core/uploads.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import type { PendingMessage } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { engineWorld, say, use, type GuestHandlers } from "./engine-helpers.ts"

function held() {
  let release: (reply: LlmReply) => void = () => {}
  const reply = new Promise<LlmReply>((resolve) => (release = resolve))
  return { script: () => reply, release: (r: LlmReply) => release(r) }
}

const lastUserText = (call: LlmCall) =>
  call.messages.at(-1)!.content.flatMap((block) => (block.type === "text" ? [block.text] : block.type === "tool_result" ? ["[tool result]"] : []))

async function startHeld(script: ((call: LlmCall) => LlmReply | Promise<LlmReply>)[], handlers: GuestHandlers = {}) {
  const first = held()
  const w = engineWorld([first.script, ...script], handlers)
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "first" })
  await expect.poll(() => w.llm.calls.length).toBe(1)
  const pending = async (as = w.alice) => (await client(w.ctx, as).json<{ pendingMessages: PendingMessage[] }>("GET", `/api/sessions/${id}`)).pendingMessages
  return { w, id, first, pending }
}

test("a message sent while the agent works waits, then reaches the model in the same run once the current tool calls finish", async () => {
  const { w, id, first, pending } = await startHeld([() => say("Checked both.")], {
    ls: () => ({ entries: [], truncated: false, uploads: [] }),
  })
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "also check the tests" })
  expect(await pending()).toMatchObject([{ text: "also check the tests", userId: w.alice.id, returned: false }])
  expect((await w.events(id)).map((e) => e.kind)).toEqual(["workspace_context_snapshot", "user_msg"])

  first.release(use(["LS", {}]))
  await w.idle()

  expect((await w.events(id)).map((e) => [e.kind, e.text ?? e.name])).toEqual([
    ["workspace_context_snapshot", undefined],
    ["user_msg", "first"],
    ["assistant_msg", ""],
    ["tool_call", "LS"],
    ["tool_result", "LS"],
    ["user_msg", "also check the tests"],
    ["assistant_msg", "Checked both."],
  ])
  expect(lastUserText(w.llm.calls[1]!)).toEqual(["[tool result]", "also check the tests"])
  expect(await pending()).toEqual([])
  expect(w.llm.calls.length).toBe(2)
  expect(w.row(id)).toMatchObject({ status: "waiting" })
})

test("a message that arrives while the model writes its final reply makes the agent carry on instead of ending its turn", async () => {
  const { w, id, first } = await startHeld([() => say("Second answer.")])
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "one more thing" })
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "and another" })
  first.release(say("First answer."))
  await w.idle()

  expect((await w.events(id)).map((e) => [e.kind, e.text])).toEqual([
    ["workspace_context_snapshot", undefined],
    ["user_msg", "first"],
    ["assistant_msg", "First answer."],
    ["user_msg", "one more thing"],
    ["user_msg", "and another"],
    ["assistant_msg", "Second answer."],
  ])
  const second = w.llm.calls[1]!
  expect(second.messages.at(-2)).toEqual({ role: "assistant", content: [{ type: "text", text: "First answer." }] })
  expect(lastUserText(second)).toEqual(["one more thing", "and another"])
  expect(w.row(id)).toMatchObject({ status: "waiting", current_actor_user_id: w.alice.id })
})

test("while the agent works for one member, another member's message is refused until it waits again", async () => {
  const { w, id, first, pending } = await startHeld([])
  const refused = await client(w.ctx, w.bob)("POST", `/api/sessions/${id}/messages`, { text: "and from me" })
  expect(refused.status).toBe(409)
  expect(((await refused.json()) as { error: { message: string } }).error.message).toBe(
    "alice is driving this session right now. You can reply once the agent is waiting again.",
  )
  expect(await pending(w.bob)).toEqual([])
  first.release(say("Done."))
  await w.idle()
  await client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/messages`, { text: "now me" })
  await w.idle()
  expect(w.row(id)).toMatchObject({ current_actor_user_id: w.bob.id })
})

test("stopping the agent hands waiting messages back to their authors only, and a later turn does not send them", async () => {
  const { w, id, first, pending } = await startHeld([() => say("Answer to bob.")])
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "alice's idea" })
  await w.api.json("POST", `/api/sessions/${id}/interrupt`)
  first.release(say("Too late."))

  const [mine] = await pending()
  expect(mine).toMatchObject({ text: "alice's idea", returned: true })
  expect(await pending(w.bob)).toEqual([])

  await client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/messages`, { text: "bob asks" })
  await w.idle()
  expect((await w.events(id)).filter((e) => e.kind === "user_msg").map((e) => e.text)).toEqual(["first", "bob asks"])

  expect(await status(client(w.ctx, w.bob).json("DELETE", `/api/sessions/${id}/pending-messages/${mine!.id}`))).toBe(403)
  expect(await w.api.json("DELETE", `/api/sessions/${id}/pending-messages/${mine!.id}`)).toEqual({ text: "alice's idea", attachmentIds: [] })
  expect(await pending()).toEqual([])
})

test("a waiting message can be taken back until the agent has it", async () => {
  const { w, id, first, pending } = await startHeld([() => say("Done.")])
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "never mind" })
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "keep this" })
  const [dropped, kept] = await pending()
  expect(await status(client(w.ctx, w.bob).json("DELETE", `/api/sessions/${id}/pending-messages/${dropped!.id}`))).toBe(403)
  await w.api.json("DELETE", `/api/sessions/${id}/pending-messages/${dropped!.id}`)

  first.release(say("First."))
  await w.idle()
  expect((await w.events(id)).filter((e) => e.kind === "user_msg").map((e) => e.text)).toEqual(["first", "keep this"])
  expect(await status(w.api.json("DELETE", `/api/sessions/${id}/pending-messages/${kept!.id}`))).toBe(409)
})

test("waiting messages are dropped when the session is aborted", async () => {
  const { w, id, first, pending } = await startHeld([])
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "later" })
  await w.api.json("POST", `/api/sessions/${id}/abort`)
  first.release(say("Too late."))
  await w.idle()
  expect(await pending()).toEqual([])
  expect(w.ctx.db.all("SELECT * FROM pending_messages")).toEqual([])
})

test("a waiting message is refused when its attachment is gone, when the session can't spend more, and in scheduled runs", async () => {
  const { w, id, first } = await startHeld([])
  expect(await status(w.api.json("POST", `/api/sessions/${id}/messages`, { text: "see file", attachmentIds: ["up_missing"] }))).toBe(400)
  w.ctx.db.run("UPDATE sessions SET usage_usd = budget_usd WHERE id = ?", id)
  expect(await status(w.api.json("POST", `/api/sessions/${id}/messages`, { text: "more" }))).toBe(409)
  w.ctx.db.run(
    "UPDATE sessions SET usage_usd = 0, is_scheduled = 1, initiator_user_id = NULL, current_actor_user_id = NULL, schedule_prompt = 'x' WHERE id = ?",
    id,
  )
  expect(await status(w.api.json("POST", `/api/sessions/${id}/messages`, { text: "hi" }))).toBe(409)
  expect(w.ctx.db.all("SELECT * FROM pending_messages")).toEqual([])
  first.release(say("Done."))
  await w.idle()
})

test("a message from someone who lost access to the workspace while it waited is not given to the agent", async () => {
  const { w, id, first } = await startHeld([])
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "from alice" })
  w.ctx.db.run("UPDATE users SET disabled = 1 WHERE id = ?", w.alice.id)
  first.release(say("Done."))
  await w.idle()
  expect(w.ctx.db.all("SELECT seq FROM session_events WHERE session_id = ? AND kind = 'user_msg'", id)).toHaveLength(1)
  expect(w.row(id).status).toBe("waiting")
})

test("a final reply ends the run when the only waiting message comes from someone who has lost access", async () => {
  const first = held()
  const w = engineWorld([first.script, say("Should not be asked.")])
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "first" })
  await expect.poll(() => w.llm.calls.length).toBe(1)
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "from alice" })
  w.ctx.db.run("UPDATE users SET disabled = 1 WHERE id = ?", w.alice.id)
  first.release(say("Done."))
  await w.idle()

  expect(w.llm.calls.length).toBe(1)
  expect(w.ctx.db.all<{ kind: string }>("SELECT kind FROM session_events WHERE session_id = ? ORDER BY seq", id).map((e) => e.kind)).toEqual([
    "workspace_context_snapshot",
    "user_msg",
    "assistant_msg",
  ])
  expect(w.row(id)).toMatchObject({ status: "waiting" })
})

test("the files attached to a waiting message are deleted when the session ends before the agent takes it", async () => {
  const first = held()
  const w = engineWorld([first.script])
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "first" })
  await expect.poll(() => w.llm.calls.length).toBe(1)
  const upload = await createUpload(w.ctx, w.alice, w.teamWs, { filename: "notes.txt", mimeType: "text/plain", data: Buffer.from("notes") })
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "see the file", attachmentIds: [upload] })
  await w.api.json("POST", `/api/sessions/${id}/abort`)
  first.release(say("Too late."))
  await w.idle()

  expect(w.ctx.db.all("SELECT * FROM pending_messages")).toEqual([])
  expect(w.ctx.db.get("SELECT id FROM workspace_uploads WHERE id = ?", upload)).toBeUndefined()
})

test("sending a waiting message now stops the agent's current step and starts it on that message; other waiting messages go back to the message box", async () => {
  const { w, id, first, pending } = await startHeld([() => say("On it.")])
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "later idea" })
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "urgent: stop and fix the build" })
  const urgent = (await pending()).find((m) => m.text.startsWith("urgent"))!
  expect(await status(client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/pending-messages/${urgent.id}/send-now`))).toBe(403)

  await w.api.json("POST", `/api/sessions/${id}/pending-messages/${urgent.id}/send-now`)
  first.release(say("Too late."))
  await w.idle()

  expect((await w.events(id)).map((e) => [e.kind, e.text])).toEqual([
    ["workspace_context_snapshot", undefined],
    ["user_msg", "first"],
    ["user_msg", "urgent: stop and fix the build"],
    ["assistant_msg", "On it."],
  ])
  expect(lastUserText(w.llm.calls[1]!)).toEqual(["first", "urgent: stop and fix the build"])
  expect(await pending()).toMatchObject([{ text: "later idea", returned: true }])
  expect(await status(w.api.json("POST", `/api/sessions/${id}/pending-messages/${urgent.id}/send-now`))).toBe(409)
})
