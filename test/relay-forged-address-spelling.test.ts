import { expect, test } from "vitest"

import { edgeWorld } from "./relay-edge-helpers.ts"
import { APPS } from "./relay-helpers.ts"
import { ask, VISITOR } from "./relay-visitors.ts"

test.each(["X_Forwarded_For", "X-Forwarded_For", "X_Real_IP"])("a visitor can't slip an app an address of their choice in %s", async (name) => {
  const w = await edgeWorld(({ config }) => void (config.web.public_rate_limit_rpm = 1000))
  expect((await ask(w.visit({ purpose: "WEB_HTTP", name: `blog.${APPS}` }), { headers: { [name]: "198.51.100.99" } })).status).toBe(200)
  expect(w.app.heard).toContain(`x-forwarded-for: ${VISITOR}\r\n`)
  expect(w.app.heard).not.toContain("198.51.100.99")
})
