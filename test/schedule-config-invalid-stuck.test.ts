import { expect, test } from "vitest"

import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { createSchedule, deleteSchedule, updateSchedule, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { client } from "./client.ts"
import { envCredential, workspaceOf, world } from "./helpers.ts"

const NIGHTLY: ScheduleInput = {
  name: "nightly",
  prompt: "Deploy the docs.",
  mode: "execution",
  credentialIds: [],
  mcpServerIds: [],
  rrule: "FREQ=DAILY",
  dtstart: "2026-01-01T03:00:00",
  tzid: "UTC",
  maxRuntimeMin: 30,
  enabled: true,
}

function setup() {
  const w = world()
  const { ctx, alice, team, teamWs } = w
  const cred = envCredential(ctx, alice, `group:${team}`, "deploy")
  setResourceEnabled(ctx, alice, teamWs, "credential", cred, true)
  const id = createSchedule(ctx, alice, teamWs, { ...NIGHTLY, credentialIds: [cred] })
  setResourceEnabled(ctx, alice, teamWs, "credential", cred, false)
  expect(ctx.db.get("SELECT enabled, last_error FROM schedules WHERE id = ?", id)).toEqual({ enabled: 0, last_error: "credential_revoked" })
  return { ...w, cred, id }
}

test("deleting the schedule that made the workspace invalid lets members start sessions again", async () => {
  const { ctx, alice, bob, teamWs, id } = setup()
  deleteSchedule(ctx, alice, teamWs, id, false)
  const res = await client(ctx, bob)("POST", `/api/workspaces/${teamWs}/sessions`, { text: "hello", entryMode: "plan" })
  expect(await res.text()).not.toContain("needs attention from an admin")
  expect(workspaceOf(ctx, teamWs)).toMatchObject({ config_invalid: 0, config_invalid_reason: null })
})

test("removing the revoked credential from the schedule clears the workspace's problem", () => {
  const { ctx, alice, teamWs, id } = setup()
  updateSchedule(ctx, alice, teamWs, id, { ...NIGHTLY, credentialIds: [] })
  expect(workspaceOf(ctx, teamWs)).toMatchObject({ config_invalid: 0, config_invalid_reason: null })
})

test("an admin can switch off a schedule whose credential was turned off without first rewriting its credentials", () => {
  const { ctx, alice, teamWs, id, cred } = setup()
  expect(() => updateSchedule(ctx, alice, teamWs, id, { ...NIGHTLY, credentialIds: [cred], enabled: false })).not.toThrow()
})
