import { expect, test, vi } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("a repeat rule that never matches a date is refused with a 400 that says what is wrong, not a server error", async () => {
  const { ctx, alice, teamWs } = world()
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})
  const res = await client(ctx, alice)("POST", `/api/workspaces/${teamWs}/schedules`, {
    name: "feb-30",
    prompt: "Check the build.",
    mode: "plan",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
    dtstart: "2030-01-01T09:00:00",
    tzid: "UTC",
  })
  errors.mockRestore()
  const body = (await res.json()) as { error: { message: string } }
  expect({ status: res.status, message: body.error.message }).toMatchObject({ status: 400, message: expect.stringMatching(/repeat rule|never run/) })
})
