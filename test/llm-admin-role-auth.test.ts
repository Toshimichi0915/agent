import { expect, test } from "vitest"

import { client, status } from "./client.ts"
import { world } from "./helpers.ts"

test("non-admin members receive 403 rather than 404 when calling PUT /api/admin/model-presets/:id/models/:role with an unknown role", async () => {
  const w = world()
  const member = client(w.ctx, w.alice)
  expect(await status(member.json("PUT", "/api/admin/model-presets/default/models/nonexistent", { provider: "anthropic", model: "claude-opus-5-5" }))).toBe(403)
})
