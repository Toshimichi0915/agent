import { expect, test } from "vitest"

import { createConsoleSession } from "../src/daemon/core/auth.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { getSite, updateSite } from "../src/daemon/web/sites.ts"
import { edgeWorld, head, statusOf } from "./relay-edge-helpers.ts"
import { APPS, CONSOLE } from "./relay-helpers.ts"
import { ask, cookieOf, VISITOR } from "./relay-visitors.ts"
import { freePort, hostedSite, siteInput } from "./web-helpers.ts"

test("a sign-in to a private app ends when the app gives up its address, where a public app can receive the cookie", async () => {
  const w = await edgeWorld(undefined, { visibility: "private" })
  const session = createConsoleSession(w.ctx, w.bob.id, { address: VISITOR, device: "test" })
  const page = (name: string, path: string, cookie = "") =>
    ask(w.visit({ purpose: name === CONSOLE ? "CONSOLE_HTTP" : "WEB_HTTP", name }), { path, headers: { cookie, "sec-fetch-mode": "cors" } })
  const ticket = new URL((await page(CONSOLE, `/auth/web?site=${w.siteId}`, `__Host-hortus=${session}`)).headers.location!)
  const cookie = cookieOf(await page(`blog.${APPS}`, ticket.pathname + ticket.search))
  expect((await page(`blog.${APPS}`, "/", cookie)).status).toBe(200)

  const { name, command, port, cwd } = getSite(w.ctx, w.siteId)!
  const alice = w.ctx.db.get<UserRow>("SELECT * FROM users WHERE id = ?", w.alice.id)!
  await updateSite(w.ctx, alice, w.siteId, { name, subdomain: "moved", command, port, cwd, visibility: "private", credentialIds: [], enabled: true })
  await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort(), { name: "public", subdomain: "blog" }))
  expect(statusOf(await w.exchange(head("GET /", [`Cookie: ${cookie}`])))).toBe(200)

  expect((await page(`moved.${APPS}`, "/", cookie)).status).toBe(401)
})
