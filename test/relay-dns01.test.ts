import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { RequestError, type RelayConnection } from "../src/daemon/relay/connection.ts"
import { Dns01Records } from "../src/daemon/relay/dns01.ts"
import { ALL, BY_NAME, fakeRecords, refused, type Asked } from "./acme-helpers.ts"
import { testContext } from "./helpers.ts"
import { advance, useFakeTime } from "./relay-helpers.ts"

const SECOND = 1000
const VALUE = "v".repeat(43)

beforeEach(() => {
  vi.spyOn(Math, "random").mockReturnValue(1)
})
afterEach(() => vi.restoreAllMocks())

function recordsWorld() {
  const ctx = testContext()
  useFakeTime()
  const relay = fakeRecords()
  let current: RelayConnection | null = relay.connection(ALL)
  const records = new Dns01Records(ctx, () => current)
  const cancel = new AbortController()
  const start = Date.now()
  const publish = (value = VALUE, signal = cancel.signal) => {
    let outcome: "waiting" | "published" | Error = "waiting"
    records.publish("web_base", value, signal).then(
      () => (outcome = "published"),
      (error: Error) => (outcome = error),
    )
    return { outcome: () => outcome }
  }
  return {
    ctx,
    relay,
    records,
    cancel,
    publish,
    use: (connection: RelayConnection | null) => (current = connection),
    stored: () => ctx.db.all<{ txt_value: string }>("SELECT txt_value FROM relay_dns01_records").map(({ txt_value }) => txt_value),
    asked: (type: "SET" | "CLEAR") => relay.asked.flatMap((asked) => (asked.type === `ACME_DNS01_${type}` ? [Math.round((asked.at - start) / SECOND)] : [])),
  }
}

const only = (type: "SET" | "CLEAR", answer: () => Promise<unknown>) => (asked: Asked) => (asked.type === `ACME_DNS01_${type}` ? answer() : undefined)
const timedOut = () => new RequestError("timeout", "The relay didn't answer in time.")
const lost = () => new RequestError("closed", "The connection closed.")
const never = () => new Promise<never>(() => {})

describe("publishing a record", () => {
  test.each([
    [-5, 0],
    [0, 0],
    [12_000, 12_000],
    [60_000, 60_000],
    [3_600_000, 60_000],
  ])("waits as long as the relay says (%i ms), between 0 and 60 seconds", async (hint, wait) => {
    const w = recordsWorld()
    w.relay.hintMs = hint
    const { outcome } = w.publish()
    await advance(Math.max(wait - 1, 0))
    if (wait > 0) expect(outcome()).toBe("waiting")
    await advance(1)
    expect(outcome()).toBe("published")
    expect(w.relay.asked).toMatchObject([{ type: "ACME_DNS01_SET", target: "web_base", txt_value: VALUE }])
  })

  test("the record is remembered before the relay is asked, so that a crash can't leave it behind", async () => {
    const w = recordsWorld()
    let stored: string[] = []
    w.relay.answers = async () => void (stored = w.stored())
    w.publish()
    await advance(1)
    expect(stored).toEqual([VALUE])
  })

  test("a record the relay refused needs no clean-up", async () => {
    const w = recordsWorld()
    w.relay.answers = () => Promise.reject(refused("dns01_limit_exceeded"))
    const { outcome } = w.publish()
    await advance(60 * SECOND)
    expect(outcome()).toMatchObject({ code: "dns01_limit_exceeded" })
    expect(w.asked("CLEAR")).toEqual([])
    expect(w.stored()).toEqual([])
  })

  test("a request that timed out is cleared, in case the record was published", async () => {
    const w = recordsWorld()
    w.relay.answers = only("SET", () => Promise.reject(timedOut()))
    const { outcome } = w.publish()
    await advance(1)
    expect(outcome()).toMatchObject({ kind: "timeout" })
    expect(w.asked("CLEAR")).toEqual([0])
    expect(w.stored()).toEqual([])
  })

  test("a request whose connection closed is cleared on the connection in use now", async () => {
    const w = recordsWorld()
    const next = fakeRecords()
    w.relay.answers = async () => {
      w.use(next.connection(ALL))
      throw lost()
    }
    w.publish()
    await advance(1)
    expect(w.relay.asked).toHaveLength(1)
    expect(next.asked).toMatchObject([{ type: "ACME_DNS01_CLEAR", target: "web_base", txt_value: VALUE }])
  })

  test("a cancelled request is cleared once the relay has answered it", async () => {
    const w = recordsWorld()
    let answer = () => {}
    w.relay.answers = only("SET", () => new Promise<void>((resolve) => (answer = resolve)))
    const { outcome } = w.publish()
    await advance(SECOND)
    w.cancel.abort(new Error("cancelled"))
    await advance(SECOND)
    expect(outcome()).toMatchObject({ message: "cancelled" })
    expect(w.asked("CLEAR")).toEqual([])
    answer()
    await advance(1)
    expect(w.asked("CLEAR")).toEqual([2])
    expect(w.relay.published.size).toBe(0)
  })

  test("nothing is asked without a connection that can do it", async () => {
    const w = recordsWorld()
    for (const connection of [null, w.relay.connection(BY_NAME)]) {
      w.use(connection)
      const { outcome } = w.publish()
      await advance(1)
      expect(outcome()).toBeInstanceOf(RequestError)
    }
    expect([w.relay.asked, w.stored()]).toEqual([[], []])
  })
})

describe("a record that is needed again, because the authority gave out the same order once more", () => {
  const again = (w: ReturnType<typeof recordsWorld>) => w.publish(VALUE, new AbortController().signal)
  const keptUntilWithdrawn = async (w: ReturnType<typeof recordsWorld>) => {
    await advance(60 * SECOND)
    expect([...w.relay.published.keys(), ...w.stored()]).toEqual([VALUE, VALUE])
    w.records.withdraw(VALUE)
    await advance(1)
    expect([...w.relay.published.keys(), ...w.stored()]).toEqual([])
  }

  test("isn't removed by a clean-up that was to be tried again", async () => {
    const w = recordsWorld()
    w.publish()
    await advance(1)
    w.relay.answers = only("CLEAR", () => Promise.reject(refused("dns01_backend_error")))
    w.records.withdraw(VALUE)
    await advance(SECOND)
    w.relay.answers = () => undefined
    const { outcome } = again(w)
    await advance(1)
    expect(outcome()).toBe("published")
    await keptUntilWithdrawn(w)
  })

  test.each(["succeeds", "fails"])(
    "is published only after a clean-up already on its way, as the relay may answer in any order, also when that %s",
    async (how) => {
      const w = recordsWorld()
      w.publish()
      await advance(1)
      let end = () => {}
      w.relay.answers = only(
        "CLEAR",
        () => new Promise((resolve, reject) => (end = how === "fails" ? () => reject(refused("dns01_backend_error")) : () => resolve(null))),
      )
      w.records.withdraw(VALUE)
      const { outcome } = again(w)
      await advance(SECOND)
      expect(w.asked("SET")).toEqual([0])
      w.relay.answers = () => undefined
      end()
      await advance(1)
      expect([outcome(), w.asked("SET")]).toEqual(["published", [0, 1]])
      await keptUntilWithdrawn(w)
    },
  )

  test("isn't removed when the relay answers the request of the earlier attempt, which was cancelled", async () => {
    const w = recordsWorld()
    let answer = () => {}
    w.relay.answers = only("SET", () => new Promise<void>((resolve) => (answer = resolve)))
    w.publish()
    await advance(1)
    w.cancel.abort(new Error("cancelled"))
    w.relay.answers = () => undefined
    again(w)
    await advance(1)
    answer()
    await keptUntilWithdrawn(w)
  })

  test("is published after a restart once the clean-up of what was left has ended", async () => {
    const w = recordsWorld()
    w.publish()
    await advance(1)
    const restarted = new Dns01Records(w.ctx, () => w.relay.connection(ALL))
    restarted.routesAccepted(w.relay.connection(ALL))
    void restarted.publish("web_base", VALUE, w.cancel.signal)
    await advance(1)
    expect(w.relay.asked.map(({ type }) => type)).toEqual(["ACME_DNS01_SET", "ACME_DNS01_CLEAR", "ACME_DNS01_SET"])
    expect([...w.relay.published.keys(), ...w.stored()]).toEqual([VALUE, VALUE])
  })

  test("is still removed when the relay refuses to publish it once more", async () => {
    const w = recordsWorld()
    w.publish()
    await advance(1)
    w.relay.answers = (asked) => Promise.reject(refused(asked.type === "ACME_DNS01_SET" ? "dns01_rate_limited" : "dns01_backend_error"))
    w.records.withdraw(VALUE)
    await advance(SECOND)
    const { outcome } = again(w)
    await advance(SECOND)
    expect(outcome()).toMatchObject({ code: "dns01_rate_limited" })
    w.relay.answers = () => undefined
    await advance(60 * SECOND)
    expect([...w.relay.published.keys(), ...w.stored()]).toEqual([])
  })

  test("isn't waited for any longer once the order is cancelled", async () => {
    const w = recordsWorld()
    w.publish()
    await advance(1)
    w.relay.answers = only("CLEAR", never)
    w.records.withdraw(VALUE)
    const { outcome } = w.publish()
    await advance(1)
    w.cancel.abort(new Error("cancelled"))
    await advance(1)
    expect(outcome()).toMatchObject({ message: "cancelled" })
    expect(w.asked("SET")).toEqual([0])
  })
})

describe("removing a record", () => {
  const published = async () => {
    const w = recordsWorld()
    w.publish()
    await advance(1)
    return w
  }

  test("happens once, when it is no longer needed", async () => {
    const w = await published()
    w.records.withdraw(VALUE)
    await advance(400 * SECOND)
    expect(w.asked("CLEAR")).toEqual([0])
    expect(w.stored()).toEqual([])
  })

  test.each<[string, () => RequestError]>([
    ["timed out", timedOut],
    ["failed in the relay's backend", () => refused("dns01_backend_error")],
    ["got a code hortus doesn't know", () => refused("dns01_cosmic_rays")],
    ["got a malformed answer", () => new RequestError("malformed", "Malformed.")],
  ])("is tried again after it %s, more and more rarely, until the relay removes the record itself after 300 seconds", async (_what, error) => {
    const w = await published()
    w.relay.answers = only("CLEAR", () => Promise.reject(error()))
    w.records.withdraw(VALUE)
    await advance(3600 * SECOND)
    expect(w.asked("CLEAR")).toEqual([0, 5, 15, 35, 75, 155])
    expect(w.stored()).toEqual([])
  })

  test.each(["dns01_unsupported", "dns01_invalid_request"])("ends when the relay answers %s", async (code) => {
    const w = await published()
    w.relay.answers = only("CLEAR", () => Promise.reject(refused(code)))
    w.records.withdraw(VALUE)
    await advance(400 * SECOND)
    expect(w.asked("CLEAR")).toEqual([0])
    expect(w.stored()).toEqual([])
  })

  test("waits for the next accepted routes when the connection is lost", async () => {
    const w = await published()
    w.relay.answers = only("CLEAR", () => {
      w.use(null)
      return Promise.reject(lost())
    })
    w.records.withdraw(VALUE)
    await advance(60 * SECOND)
    expect(w.stored()).toEqual([VALUE])
    w.relay.answers = () => undefined
    const next = w.relay.connection(ALL)
    w.use(next)
    await advance(10 * SECOND)
    expect(w.asked("CLEAR")).toEqual([0])
    w.records.routesAccepted(next)
    await advance(1)
    expect(w.asked("CLEAR")).toEqual([0, 70])
    expect(w.stored()).toEqual([])
  })

  test("moves to the new connection when the old one closes during a handover", async () => {
    const w = await published()
    let close = () => {}
    w.relay.answers = only("CLEAR", () => new Promise((_resolve, reject) => (close = () => reject(lost()))))
    w.records.withdraw(VALUE)
    await advance(SECOND)
    const next = w.relay.connection(ALL)
    w.use(next)
    w.records.routesAccepted(next)
    w.relay.answers = () => undefined
    close()
    await advance(SECOND)
    expect(w.asked("CLEAR")).toEqual([0, 1])
    expect(w.stored()).toEqual([])
  })

  test("is dropped when routes are accepted on a connection without dns01_wildcard, and not before", async () => {
    const w = await published()
    w.relay.answers = only("CLEAR", () => Promise.reject(timedOut()))
    w.records.withdraw(VALUE)
    await advance(1)
    const without = w.relay.connection(BY_NAME)
    w.use(without)
    await advance(60 * SECOND)
    expect(w.stored()).toEqual([VALUE])
    w.records.routesAccepted(without)
    expect(w.stored()).toEqual([])
    await advance(400 * SECOND)
    expect(w.asked("CLEAR")).toEqual([0])
  })

  test("happens after a restart too, unless the relay has removed the record by then", async () => {
    for (const [age, cleared] of [
      [10, 1],
      [301, 0],
    ] as const) {
      const w = await published()
      w.use(null)
      await advance(age * SECOND)
      const relay = fakeRecords()
      const next = relay.connection(ALL)
      const restarted = new Dns01Records(w.ctx, () => next)
      restarted.routesAccepted(next)
      await advance(1)
      expect(relay.asked).toHaveLength(cleared)
      expect(w.stored()).toEqual([])
    }
  })

  test("leaves records alone that an order still needs", async () => {
    const w = await published()
    const other = "w".repeat(43)
    w.publish(other)
    await advance(1)
    w.records.routesAccepted(w.relay.connection(ALL))
    w.records.withdraw(other)
    await advance(1)
    expect(w.stored()).toEqual([VALUE])
  })

  test("at shutdown covers every record, and takes at most 2 seconds and leaves no timer when the relay doesn't answer", async () => {
    const answers = [() => Promise.resolve(), never, () => Promise.reject(refused("dns01_backend_error"))]
    for (const answer of answers) {
      const w = await published()
      w.publish("w".repeat(43))
      await advance(1)
      w.relay.answers = only("CLEAR", answer)
      let done = false
      void w.records.clearAll().then(() => (done = true))
      await advance(2 * SECOND)
      expect(done).toBe(true)
      expect(w.asked("CLEAR")).toHaveLength(2)
      expect(vi.getTimerCount()).toBe(0)
    }
  })
})
