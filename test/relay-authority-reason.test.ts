import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { BY_NAME, orderWorld } from "./acme-helpers.ts"
import { problem } from "./fake-acme.ts"
import { CONSOLE } from "./relay-helpers.ts"

const MINUTE = 60_000

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

type World = Awaited<ReturnType<typeof orderWorld>>
const said = (w: World) => [...w.alerts(), ...vi.mocked(console.warn).mock.calls.map(String)].join("\n")

test("the link with which an admin lifts a pause that Let's Encrypt put on a name is given in full", async () => {
  const w = await orderWorld()
  const link = `https://portal.letsencrypt.org/sfe/v1/unpause?jwt=${"eyJhbGciOiJIUzI1NiJ9.".repeat(16)}end`
  const detail = `Your account is temporarily prevented from requesting certificates for ${CONSOLE} and possibly others. Please visit: ${link}`
  w.acme.onRequest = (path) => (path === "/new-order" ? problem(429, "rateLimited", detail) : null)
  w.join(BY_NAME)
  await w.pass(MINUTE)
  expect(said(w)).toContain("temporarily prevented")
  expect(said(w)).toContain(link)
})

test("the reason is given when the authority refuses an order only after it got the certificate request", async () => {
  const w = await orderWorld()
  const error = { type: "urn:ietf:params:acme:error:caa", detail: `CAA record for ${CONSOLE} prevents issuance`, status: 403 }
  w.acme.onRequest = (path) =>
    path === "/order/0" && w.acme.orders[0]?.certificateKey
      ? { status: 200, body: { status: "invalid", identifiers: [], authorizations: [], finalize: "https://localhost/finalize", error } }
      : null
  w.join(BY_NAME)
  await w.pass(MINUTE)
  expect(said(w)).toContain("didn't issue a certificate")
  expect(said(w)).toContain("CAA record")
})
