import { expect, test } from "vitest"

import { accessibleWorkspace, getUser } from "../src/daemon/core/acl.ts"
import { setUserDisabled } from "../src/daemon/core/users.ts"
import { client, ORIGIN } from "./client.ts"
import { world } from "./helpers.ts"

const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

function slowBody() {
  let push!: (text: string) => void
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (text) => {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      }
    },
  })
  return { body, finish: (text: string) => push(text) }
}

test("accessibleWorkspace refuses a user who was disabled after their request was authenticated", () => {
  const w = world()
  const bobAtRequestStart = getUser(w.ctx, w.bob.id)!
  setUserDisabled(w.ctx, w.root, w.bob.id, true)
  expect(() => accessibleWorkspace(w.ctx, bobAtRequestStart, w.teamWs)).toThrow()
})

test("a member disabled while their request body is still arriving cannot start a session in the group workspace", async () => {
  const w = world()
  const api = client(w.ctx, w.bob)
  const { body, finish } = slowBody()
  const payload = JSON.stringify({ text: "written after my account was disabled" })
  const pending = api.raw(`/api/workspaces/${w.teamWs}/sessions`, {
    method: "POST",
    body,
    duplex: "half",
    headers: {
      origin: ORIGIN,
      host: "localhost:7443",
      "x-hortus": "1",
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
    },
  } as RequestInit)
  await tick()
  setUserDisabled(w.ctx, w.root, w.bob.id, true)
  finish(payload)
  const res = await pending
  expect(w.ctx.db.all("SELECT id FROM sessions WHERE initiator_user_id = ?", w.bob.id)).toEqual([])
  expect(res.status).not.toBe(200)
})

test("a member disabled while their upload is still arriving cannot store a file in the group workspace", async () => {
  const w = world()
  w.ctx.llm = async () => ({ content: [{ type: "text", text: "CLEAN" }], stopReason: "end_turn", tokensIn: 1, tokensOut: 1, usd: 0 })
  const api = client(w.ctx, w.bob)
  const boundary = "----hortusreview"
  const { body, finish } = slowBody()
  const pending = api.raw(`/api/workspaces/${w.teamWs}/uploads`, {
    method: "POST",
    body,
    duplex: "half",
    headers: { origin: ORIGIN, host: "localhost:7443", "x-hortus": "1", "content-type": `multipart/form-data; boundary=${boundary}` },
  } as RequestInit)
  await tick()
  setUserDisabled(w.ctx, w.root, w.bob.id, true)
  finish(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="late.txt"\r\nContent-Type: text/plain\r\n\r\nuploaded after my account was disabled\r\n--${boundary}--\r\n`,
  )
  const res = await pending
  expect(w.ctx.db.all("SELECT id FROM workspace_uploads WHERE uploaded_by_user_id = ?", w.bob.id)).toEqual([])
  expect(res.status).not.toBe(200)
})
