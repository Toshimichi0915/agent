import dns from "node:dns"
import { once } from "node:events"
import { createServer } from "node:https"
import type { AddressInfo } from "node:net"
import { expect, test, vi } from "vitest"

import { createFakeCa } from "./fake-ca.ts"
import { causeOf, relayWorld } from "./relay-helpers.ts"

test("an https:// proxy is asked for its own certificate, not for the relay's", async ({ onTestFinished }) => {
  const asked: string[] = []
  const certificate = await (await createFakeCa()).issue("proxy.example.net")
  const proxy = createServer({ ...certificate, SNICallback: (name, done) => (asked.push(name), done(null)) })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  onTestFinished(() => void proxy.close())
  const { lookup } = dns
  vi.spyOn(dns, "lookup").mockImplementation(((name: string, ...rest: [object, () => void]) =>
    lookup(name === "proxy.example.net" ? "127.0.0.1" : name, ...rest)) as never)
  onTestFinished(() => void vi.restoreAllMocks())

  const { attempt } = await relayWorld()
  vi.stubEnv("HTTPS_PROXY", `https://proxy.example.net:${(proxy.address() as AddressInfo).port}`)
  await causeOf(attempt())
  expect(asked).toEqual(["proxy.example.net"])
})
