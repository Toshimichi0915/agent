import { fileURLToPath } from "node:url"

import { ADMIN_PW, assert, run } from "./lib.mjs"

const LEAD_MS = 20_000
const realNow = Date.now()
const fakeNow = new Date(realNow).setUTCHours(24, 0, 0, 0) - LEAD_MS
process.env.HORTUS_REVIEW_CLOCK_OFFSET_MS = String(fakeNow - realNow)
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import ${fileURLToPath(new URL("shifted-clock.mjs", import.meta.url))}`

await run("r23-rst", async (t) => {
  const A = await t.page()
  await A.clock.install({ time: new Date(Date.now() + (fakeNow - realNow)) })
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const day = new Date(fakeNow).toISOString().slice(0, 10)
  t.db((db) => db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, 'global', 0, 1000)").run(day))

  await A.goto(`${t.BASE}/w/${wid}/new`)
  const callout = A.getByText(/Today's spending limit for this server has been reached/)
  await callout.waitFor()
  const said = (await callout.innerText()).replace(/\s+/g, " ")
  const composer = A.getByLabel("Message to hortus")
  assert(await composer.isDisabled(), "precondition: the message box should be disabled while the limit is reached")

  const resetAt = new Date(fakeNow + LEAD_MS)
  await callout.waitFor({ state: "hidden", timeout: LEAD_MS + 60_000 - (Date.now() - realNow) }).catch(() => {})
  const serverSays = (await t.api(A, "GET", "/api/snapshot")).body.serverBlock
  const stillBlocked = (await callout.count()) > 0 && (await composer.isDisabled())
  assert(
    !stillBlocked,
    `the page said "New sessions can't start right now — ${said}". A minute after that reset (${resetAt.toISOString()}, with the hortus server's clock past it too, so a fresh snapshot reports serverBlock=${JSON.stringify(serverSays)}), the notice is still shown and the message box is still disabled: nothing re-checks the limit when the day rolls over — the server pushes a new snapshot only when something is written, and an idle server writes nothing — so a person who waits for the stated time stays locked out until they reload the page. The same holds for the session page's "The agent can't continue right now" and for a workspace's own daily limit.`,
  )
})
