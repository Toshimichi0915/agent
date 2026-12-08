import { afterEach, expect, test, vi } from "vitest"

import { initAdmin } from "../src/daemon/core/auth.ts"
import { client } from "./client.ts"
import { testContext } from "./helpers.ts"

afterEach(() => vi.restoreAllMocks())

test("an operator who turned console.trust_proxy on is told when it is being ignored", async () => {
  const ctx = testContext()
  await initAdmin(ctx, { username: "root", password: "correct horse battery" })
  // A proxy in another container (or host) reaches hortusd over a bridge address, so hortusd has to listen on 0.0.0.0.
  ctx.config.console.listen = "0.0.0.0:7443"
  ctx.config.console.trust_proxy = true
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  await client(ctx)("POST", "/api/auth/login", { username: "root", password: "wrong password 1" }, { "x-forwarded-for": "203.0.113.9" })
  // X-Forwarded-For is (per spec) ignored here, so every visitor shares the proxy's address for the 30-per-address
  // sign-in limit: 30 bad attempts by anyone lock everybody out. Round 24 added a warning for trust_proxy *off*
  // behind a local proxy; with trust_proxy *on* but not honoured nothing is logged, so the operator believes it works.
  expect(warn.mock.calls.flat().join("\n")).toMatch(/trust_proxy/)
})
