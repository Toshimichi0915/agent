import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"
import { fakePlatform } from "./platform.ts"

test("a workspace webhook may reach an internal address on the workspace's egress allow list (spec: Workspace Webhooks use workspace + global egress_allow_cidrs)", async () => {
  const { ctx, alice, teamWs } = world()
  const platform = await fakePlatform(ctx, { "POST /hooks/team": () => ({ ok: true }) })
  ctx.db.run("UPDATE workspaces SET egress_allow_cidrs = ? WHERE id = ?", JSON.stringify([{ cidr: "10.20.30.40/32" }]), teamWs)
  const api = client(ctx, alice)
  const { id } = await api.json<{ id: string }>("POST", "/api/notification-channels", {
    ownerKind: "workspace",
    workspaceId: teamWs,
    kind: "webhook",
    url: "http://10.20.30.40/hooks/team",
    events: ["*"],
  })

  const response = await api("POST", `/api/notification-channels/${id}/test`)
  expect(await response.json()).toEqual({ ok: true })
  expect(platform.calls("POST /hooks/team")).toHaveLength(1)
})
