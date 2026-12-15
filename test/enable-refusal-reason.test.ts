import { expect, test } from "vitest"

import { client } from "./client.ts"
import { envCredential, world } from "./helpers.ts"

const refusal = async (res: Response) => ({ status: res.status, message: ((await res.json()) as { error: { message: string } }).error.message })

test("turning on a personal credential in a group workspace says it is personal, not that a member lacks access", async () => {
  const { ctx, alice, teamWs } = world()
  const personal = envCredential(ctx, alice, `user:${alice.id}`, "mine")
  const res = await client(ctx, alice)("PUT", `/api/workspaces/${teamWs}/resources/credential/${personal}`)
  const { status, message } = await refusal(res)
  expect(status).toBe(409)
  expect(message).not.toMatch(/not every member is allowed/)
})

test("turning on another workspace's session logs says logs stay with their own workspace, not that a member lacks access", async () => {
  const { ctx, alice, teamWs, aliceWs } = world()
  const logs = ctx.db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", teamWs)!.id
  const res = await client(ctx, alice)("PUT", `/api/workspaces/${aliceWs}/resources/data_source/${logs}`)
  const { status, message } = await refusal(res)
  expect(status).toBe(409)
  expect(message).not.toMatch(/not every member is allowed/)
})
