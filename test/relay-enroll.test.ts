import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { version } from "../src/daemon/relay/connection.ts"
import { awaitApproval, checkLogin, enrollWithToken, startLogin, type Relay, type Server } from "../src/daemon/relay/enroll.ts"
import { enrollMac, newIdentity, tokenId, tokenProof } from "../src/daemon/relay/identity.ts"
import type { FakeAnswer, FakeRelay } from "./fake-relay.ts"
import { advance, nothingLeft, startRelay, until, useFakeTime } from "./relay-helpers.ts"

const TOKEN = "hrp-example-token-000102030405060708090a0b0c0d0e0f"
const NAMES = { instance_id: "demo", console_host: "demo.hortus.me", web_base_domain: "demo.hortus.app" }
const OTHER_KEY = "0".repeat(64)

let relay: FakeRelay
let at: Relay
let server: Server

beforeEach(async () => {
  relay = await startRelay()
  relay.tokens = [TOKEN]
  at = { endpoint: relay.endpoint, ca: [relay.ca], pin: null }
  server = { publicKey: newIdentity().publicKey, version, name: undefined }
})

const signed = (body: object | string): FakeAnswer => {
  const text = typeof body === "string" ? body : JSON.stringify(body)
  return { status: 200, headers: { "Hortus-Enroll-MAC": enrollMac(TOKEN, server.publicKey, Buffer.from(text)) }, body: text }
}
const refusalOf = (enrolling: Promise<unknown>) =>
  enrolling.then(
    () => "it was accepted",
    (error: Error) => error.message,
  )

describe("with a token", () => {
  test("the relay gets a proof of the token and the public key, never the token itself", async () => {
    const { answer, pin } = await enrollWithToken(at, TOKEN, { ...server, name: "garden" })
    expect(answer).toMatchObject({ instance_id: "garden", console_host: "garden.hortus.me", web_base_domain: "garden.hortus.app" })
    expect(pin).toBeNull()
    const proof = { token_id: tokenId(TOKEN), token_proof: tokenProof(TOKEN, server.publicKey) }
    expect(relay.enrollRequests.map(({ path, body }) => [path, body])).toEqual([
      ["/v1/enroll", { ...proof, instance_pubkey: server.publicKey, hortusd_version: version, preferred_slug: "garden" }],
    ])
  })

  test("the same token and key get the same answer again, and another key is refused", async () => {
    const first = await enrollWithToken(at, TOKEN, server)
    expect(await enrollWithToken(at, TOKEN, server)).toEqual(first)
    expect(relay.instances).toHaveLength(1)
    expect(await refusalOf(enrollWithToken(at, TOKEN, { ...server, publicKey: newIdentity().publicKey }))).toContain("didn't accept the token")
  })

  test("a pin given on the command line wins, or else the relay's own, which must be the key of this connection", async () => {
    relay.enrollment = { relay_spki_pin: relay.pin }
    expect((await enrollWithToken(at, TOKEN, server)).pin).toBe(relay.pin)
    relay.onEnroll = () => signed(NAMES)
    expect((await enrollWithToken({ ...at, pin: relay.pin }, TOKEN, server)).pin).toBe(relay.pin)
    relay.onEnroll = () => signed({ ...NAMES, relay_spki_pin: OTHER_KEY })
    for (const pin of [null, relay.pin]) {
      expect(await refusalOf(enrollWithToken({ ...at, pin }, TOKEN, server))).toContain("something is intercepting the connection")
    }
    const asked = relay.enrollRequests.length
    expect(await refusalOf(enrollWithToken({ ...at, pin: OTHER_KEY }, TOKEN, server))).toContain("not with the pinned key")
    expect(relay.enrollRequests).toHaveLength(asked)
  })

  test.each<[string, () => FakeAnswer, string]>([
    ["without a MAC", () => ({ status: 200, body: NAMES }), "doesn't prove that it knows the token"],
    [
      "whose body was changed",
      () => ({ ...(signed(NAMES) as object), status: 200, body: { ...NAMES, console_host: "evil.example" } }),
      "doesn't prove that it knows the token",
    ],
    ["without an instance ID", () => signed({ ...NAMES, instance_id: undefined }), "instance_id is missing or wrong"],
    ["with an instance ID that isn't a label", () => signed({ ...NAMES, instance_id: "De mo" }), "instance_id is missing or wrong"],
    ["without a Console host", () => signed({ instance_id: "demo" }), "console_host is missing or wrong"],
    ["with an address as the Console host", () => signed({ ...NAMES, console_host: "https://demo.hortus.me" }), "console_host is missing or wrong"],
    ["with a pin that isn't one", () => signed({ ...NAMES, relay_spki_pin: "abc" }), "relay_spki_pin is missing or wrong"],
    ["with the Console among the web apps", () => signed({ ...NAMES, console_host: "console.demo.hortus.app" }), "names that hortus can't use"],
    ["that is a list", () => signed("[]"), "an answer that hortus can't use"],
    ["that isn't JSON", () => signed("<html>"), "an answer that hortus can't use"],
    ["that is far too long", () => signed(`"${"x".repeat(200_000)}"`), "far too long an answer"],
    ["that never comes because the connection breaks", () => "drop", "broke off the connection before it had answered"],
  ])("an answer %s is refused", async (_what, answer, message) => {
    relay.onEnroll = answer
    expect(await refusalOf(enrollWithToken(at, TOKEN, server))).toContain(message)
  })

  test("a relay that doesn't answer is given up after 30 seconds", async () => {
    relay.onEnroll = () => "hang"
    useFakeTime()
    const refusal = refusalOf(enrollWithToken(at, TOKEN, server))
    await until(() => relay.enrollRequests.length === 1)
    await advance(29_000)
    expect(vi.getTimerCount()).toBe(1)
    await advance(1_000)
    expect(await refusal).toContain("didn't answer within 30 seconds")
  })

  test.each([
    [400, {}, "Update hortus or the relay"],
    [401, {}, "didn't accept the token"],
    [404, {}, "doesn't enroll servers with a token. Try `hortus relay login`"],
    [501, {}, "doesn't enroll servers with a token. Try `hortus relay login`"],
    [409, {}, "already has an enrollment with this key"],
    [429, { "retry-after": "240" }, "Try again in 4 minutes."],
    [429, {}, "Try again in a minute."],
    [503, {}, "Try again in a few minutes."],
    [302, { location: "https://elsewhere.test/" }, "HTTP 302, which a hortus relay doesn't do"],
  ])("HTTP %i with %j is explained, with what the relay says about it", async (status, headers, message) => {
    relay.onEnroll = () => ({ status, headers, body: { error: "some_code", message: "Ask Ann." } })
    const refusal = await refusalOf(enrollWithToken(at, TOKEN, server))
    expect(refusal).toContain(message)
    expect(refusal).toMatch(/ The relay says: Ask Ann\.$/)
    expect(relay.enrollRequests).toHaveLength(1)
  })

  test("text of the relay can't smuggle control characters into the terminal", async () => {
    relay.onEnroll = () => ({ status: 401, body: { error: "x", message: "\u001b[2J\u001b]0;gone\u0007" } })
    expect(await refusalOf(enrollWithToken(at, TOKEN, server))).not.toContain("The relay says")
  })
})

describe("with a code shown in a browser", () => {
  const waits = () =>
    relay.enrollRequests.filter(({ path }) => path === "/v1/enroll/poll").map(({ at }, i, all) => (i === 0 ? null : (at - all[i - 1]!.at) / 1000))
  const settled = () => until(() => nothingLeft(/^(TCPSocket|TLS|GetAddrInfo)/), "a request is stuck")

  async function polled(answers: (FakeAnswer | null)[], login = {}) {
    Object.assign(relay.login, login)
    useFakeTime()
    const codes = await startLogin(at, server)
    relay.onEnroll = () => (answers.length > 0 ? answers.shift() : null)
    const started = Date.now()
    let outcome: unknown = null
    const told: number[] = []
    const waiting = awaitApproval(at, codes, (until) => void told.push((until.getTime() - started) / 1000)).then(
      (value) => (outcome = value),
      (error: Error) => (outcome = error.message),
    )
    while (outcome === null) {
      await settled()
      if (outcome === null) await vi.advanceTimersToNextTimerAsync()
    }
    await waiting
    return { outcome, told, tookS: (Date.now() - started) / 1000 }
  }

  afterEach(() => void (relay.onEnroll = null))

  const pending = { status: 200, body: { status: "pending" } }
  const approved = { status: 200, body: { status: "approved", ...NAMES } }

  test("polling goes on at the relay's interval until the code is approved", async () => {
    const { outcome, tookS } = await polled([pending, pending, approved], { interval_s: 7 })
    expect(outcome).toMatchObject({ answer: NAMES, pin: null })
    expect(waits()).toEqual([null, 7, 7])
    expect(tookS).toBe(21)
  })

  test("an approval given in the browser leads to the names that the relay chose", async () => {
    const codes = await startLogin(at, { ...server, name: "garden" })
    expect(await checkLogin(at, codes)).toBe("pending")
    relay.decide(codes.user_code, true)
    const enrolled = await checkLogin(at, codes)
    expect(enrolled).toMatchObject({ answer: { instance_id: "garden" } })
    expect(await checkLogin(at, codes)).toEqual(enrolled)
  })

  test.each([
    [0, 1],
    [1000, 60],
  ])("an interval of %i s becomes %i s", async (interval_s, wait) => {
    await polled([pending, approved], { interval_s })
    expect(waits()).toEqual([null, wait])
  })

  test("a code is polled for at most an hour", async () => {
    const { outcome, tookS } = await polled(Array(100).fill(pending), { interval_s: 60, expires_in_s: 1_000_000 })
    expect(outcome).toBe("expired")
    expect(tookS).toBe(3600)
  })

  test.each(["expired", "denied"])("%s ends it", async (status) => {
    expect((await polled([pending, { status: 200, body: { status } }])).outcome).toBe(status)
  })

  test("an unknown status counts as pending", async () => {
    expect((await polled([{ status: 200, body: { status: "in_review" } }, approved])).outcome).toMatchObject({ answer: NAMES })
  })

  test("after HTTP 429 the next poll waits as long as the relay says, and every later one 5 seconds longer than before", async () => {
    const slow = (seconds?: number): FakeAnswer => ({ status: 429, headers: seconds ? { "retry-after": String(seconds) } : {} })
    const { told } = await polled([slow(30), pending, slow(), pending, slow(2), pending, approved], { interval_s: 5 })
    expect(waits()).toEqual([null, 30, 10, 10, 15, 15, 20])
    expect(told).toEqual([])
  })

  test("a wait of more than a minute is announced with the time when it ends, at the latest when the code expires", async () => {
    const slow = { status: 429, headers: { "retry-after": "600" } }
    expect(await polled([slow, slow], { interval_s: 5, expires_in_s: 900 })).toEqual({ outcome: "expired", told: [605, 900], tookS: 900 })
  })

  test("a relay that is broken for a while or can't be reached is asked again", async () => {
    expect((await polled([{ status: 500 }, "drop", { status: 503 }, approved])).outcome).toMatchObject({ answer: NAMES })
  })

  test.each([
    [501, "doesn't enroll servers through the browser"],
    [404, "doesn't enroll servers through the browser"],
    [400, "didn't understand the request"],
  ])("HTTP %i ends it", async (status, message) => {
    expect((await polled([pending, { status }])).outcome).toContain(message)
  })

  test("an approval with unusable names or another key's pin is refused", async () => {
    const codes = await startLogin(at, server)
    relay.onEnroll = () => ({ status: 200, body: { status: "approved", ...NAMES, web_base_domain: "hortus.me" } })
    expect(await refusalOf(checkLogin(at, codes))).toContain("names that hortus can't use")
    relay.onEnroll = () => ({ status: 200, body: { status: "approved", ...NAMES, relay_spki_pin: OTHER_KEY } })
    expect(await refusalOf(checkLogin(at, codes))).toContain("something is intercepting the connection")
  })

  test.each([
    ["verification_url", "http://hortus.test/enroll"],
    ["verification_url", "javascript:alert(1)"],
    ["interval_s", "5"],
  ])("a start whose %s is %j is refused", async (member, value) => {
    relay.onEnroll = () => ({ status: 200, body: { device_code: "d", user_code: "ABCD", ...relay.login, [member]: value } })
    expect(await refusalOf(startLogin(at, server))).toContain(`${member} is missing or wrong`)
  })
})
