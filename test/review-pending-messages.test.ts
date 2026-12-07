import { expect, test } from "vitest"

import { createUpload } from "../src/daemon/core/uploads.ts"
import type { LlmReply } from "../src/daemon/llm/index.ts"
import { client } from "./client.ts"
import { engineWorld, say } from "./engine-helpers.ts"

function held() {
  let release: (reply: LlmReply) => void = () => {}
  const reply = new Promise<LlmReply>((resolve) => (release = resolve))
  return { script: () => reply, release: (r: LlmReply) => release(r) }
}

test("a final reply ends the run when the only waiting message comes from someone who has lost access", async () => {
  const first = held()
  const w = engineWorld([first.script, say("Should not be asked.")])
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "first" })
  await expect.poll(() => w.llm.calls.length).toBe(1)
  await client(w.ctx, w.bob).json("POST", `/api/sessions/${id}/messages`, { text: "from bob" })
  w.ctx.db.run("UPDATE users SET disabled = 1 WHERE id = ?", w.bob.id)
  first.release(say("Done."))
  await w.idle()

  expect(w.llm.calls.length).toBe(1)
  expect((await w.events(id)).map((e) => e.kind)).toEqual(["user_msg", "assistant_msg"])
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
