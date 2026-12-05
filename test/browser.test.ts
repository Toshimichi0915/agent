import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Browser } from "playwright-core"
import { expect, test } from "vitest"

import { renderSnapshot } from "../src/daemon/engine/tools.ts"
import { createBrowser } from "../src/exec/browser.ts"
import type { BrowserAction } from "../src/shared/exec.ts"
import { cleanup } from "./vm-helpers.ts"

type FakeContext = { storageState: unknown; userAgent: string; closed: boolean }

function timeout(): Error {
  return Object.assign(new Error("locator.click: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator('#gone')"), { name: "TimeoutError" })
}

function fake(options: { hardTimeoutMs?: number; screenshotBytes?: number } = {}) {
  const log = { launches: 0, closes: 0, contexts: [] as FakeContext[], screenshots: [] as unknown[], order: [] as string[] }
  const page = {
    evaluate: async (script: string): Promise<unknown> =>
      script.includes("querySelectorAll") ? { title: "Shop", text: "Welcome", elements: [] } : script.includes("document.title") ? "Shop" : script,
    scrollHeight: 600,
  }
  const disconnect: (() => void)[] = []
  const launch = async () => {
    log.launches++
    let url = "about:blank"
    const pageObject = {
      url: () => url,
      title: async () => "Shop",
      goto: async (target: string) => {
        log.order.push(target)
        if (target.includes("down"))
          throw new Error(`page.goto: net::ERR_CONNECTION_REFUSED at ${target}\nCall log:\n  \u001b[2m- navigating to "${target}"\u001b[22m`)
        url = target
        return { status: () => 200 }
      },
      evaluate: (script: string) => (script.includes("scrollHeight") ? Promise.resolve(page.scrollHeight) : page.evaluate(script)),
      locator: (selector: string) => ({
        first: () => ({
          click: async () => {
            if (selector === "#gone") throw timeout()
          },
          fill: async () => {},
          press: async () => {},
        }),
      }),
      screenshot: async (settings: unknown) => {
        log.screenshots.push(settings)
        return options.screenshotBytes ? Buffer.alloc(options.screenshotBytes) : Buffer.from("png-bytes")
      },
      waitForLoadState: async () => {},
    }
    return {
      version: () => "159.0.8154.6",
      on: (_event: string, listener: () => void) => disconnect.push(listener),
      close: async () => void log.closes++,
      newContext: async (settings: { storageState: unknown; userAgent: string }) => {
        const context: FakeContext = { storageState: settings.storageState, userAgent: settings.userAgent, closed: false }
        log.contexts.push(context)
        return {
          pages: () => [pageObject],
          newPage: async () => pageObject,
          close: async () => void (context.closed = true),
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
        }
      },
    } as unknown as Browser
  }
  const dir = mkdtempSync(join(tmpdir(), "hortus-browser-"))
  cleanup(() => rmSync(dir, { recursive: true, force: true }))
  const storageStatePath = join(dir, "storageState.json")
  const browser = createBrowser({ storageStatePath, launch, ...options })
  const act = (action: BrowserAction, signal = new AbortController().signal) => browser.handle(action, signal)
  return { log, page, browser, act, storageStatePath, crash: () => disconnect.forEach((listener) => listener()) }
}

const state = (value: string) => JSON.stringify({ cookies: [{ name: "sid", value, domain: "shop.test", path: "/" }], origins: [] })

test("the browser starts on first use, once, with the session's sign-ins and an ordinary Chrome identity", async () => {
  const { log, act, storageStatePath } = fake()
  writeFileSync(storageStatePath, state("one"))
  expect(log.launches).toBe(0)
  expect(await act({ action: "navigate", url: "http://shop.test/" })).toEqual({ text: 'Opened "Shop" (HTTP 200).', url: "http://shop.test/" })
  expect(await act({ action: "eval", expression: "1 + 1" })).toEqual({ text: '"1 + 1"', omittedBytes: 0, url: "http://shop.test/" })
  expect(log.launches).toBe(1)
  expect(log.contexts).toEqual([
    {
      storageState: JSON.parse(state("one")),
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
      closed: false,
    },
  ])
})

test("without saved sign-ins the browser starts empty", async () => {
  const { log, act } = fake()
  await act({ action: "snapshot" })
  expect(log.contexts[0]!.storageState).toBeUndefined()
})

test("after a secrets sync the next action gets a new context only if the sign-ins changed", async () => {
  const { log, act, browser, storageStatePath } = fake()
  writeFileSync(storageStatePath, state("one"))
  await act({ action: "navigate", url: "http://shop.test/" })
  browser.storageChanged()
  await act({ action: "snapshot" })
  expect(log.contexts).toHaveLength(1)

  writeFileSync(storageStatePath, state("two"))
  await act({ action: "snapshot" })
  expect(log.contexts).toHaveLength(1)
  browser.storageChanged()
  await act({ action: "snapshot" })
  expect(log.contexts.map((context) => [context.closed, (context.storageState as { cookies: { value: string }[] }).cookies[0]!.value])).toEqual([
    [true, "one"],
    [false, "two"],
  ])
  expect(log.launches).toBe(1)
})

test("failures are one plain sentence without Playwright's call log", async () => {
  const { act } = fake()
  await expect(act({ action: "navigate", url: "http://down.test/" })).rejects.toThrow(/^net::ERR_CONNECTION_REFUSED at http:\/\/down\.test\/$/)
  await expect(act({ action: "click", selector: "#gone" })).rejects.toThrow(
    /^Nothing usable on the page matched #gone within 15 seconds\. Take a snapshot to see what is there\.$/,
  )
})

test("a snapshot lists the page text and its interactive elements within a fixed size", async () => {
  const { act, page } = fake()
  const elements = Array.from({ length: 300 }, (_, index) => ({
    selector: `#item-${index}`,
    kind: "a",
    label: `Link number ${index} ${"x".repeat(60)}`,
    value: "",
  }))
  page.evaluate = async () => ({
    title: "Catalogue",
    text: "intro\n" + "word ".repeat(100_000) + "\noutro",
    omittedBytes: 0,
    elements: [{ selector: "#q", kind: "input:text", label: "Search", value: "shoes" }, ...elements],
  })
  const snapshot = await act({ action: "snapshot" })
  const text = renderSnapshot(snapshot.page!, snapshot.url)
  expect(text.startsWith("Catalogue\nabout:blank\n\nintro\n")).toBe(true)
  expect(text).toMatch(/\.\.\.\[truncated \d+ bytes\]\.\.\./)
  expect(text).toContain('Interactive elements (CSS selector — kind "label" = "value"):\n#q — input:text "Search" = "shoes"\n#item-0 — a "Link number 0')
  expect(text).toMatch(/\n\.\.\.\[\d+ more not listed\]$/)
  expect(Buffer.byteLength(text)).toBeLessThan(60 * 1024)
})

test("a full-page screenshot of a very tall page is cut to its first 8000 pixels", async () => {
  const { act, page, log } = fake()
  expect(await act({ action: "screenshot" })).toEqual({ text: 'Screenshot of "Shop".', url: "about:blank", png: Buffer.from("png-bytes").toString("base64") })
  page.scrollHeight = 50_000
  expect((await act({ action: "screenshot", fullPage: true })).text).toBe('Screenshot of "Shop" (the first 8000 of 50000 pixels).')
  expect(log.screenshots).toEqual([
    { type: "png", fullPage: undefined, clip: undefined },
    { type: "png", fullPage: true, clip: { x: 0, y: 0, width: 16384, height: 8000 } },
  ])
})

test("a cancelled action answers at once; later actions wait their turn and still run", async () => {
  const { act, page, log } = fake()
  let release = () => {}
  const answer = page.evaluate
  const running = new Promise<void>((started) => {
    page.evaluate = (script) => (script === "slow()" ? new Promise((resolve) => (started(), (release = () => resolve("late")))) : answer(script))
  })
  const abort = new AbortController()
  const stuck = act({ action: "eval", expression: "slow()" }, abort.signal)
  await running
  const next = act({ action: "navigate", url: "http://shop.test/after" })
  const skipped = new AbortController()
  const never = act({ action: "navigate", url: "http://shop.test/skipped" }, skipped.signal)
  skipped.abort()
  abort.abort()
  await expect(stuck).rejects.toThrow(/^cancelled$/)
  await expect(never).rejects.toThrow(/^cancelled$/)
  await new Promise((done) => setTimeout(done, 20))
  expect(log.order).toEqual([])
  release()
  expect((await next).url).toBe("http://shop.test/after")
  expect(log.order).toEqual(["http://shop.test/after"])
})

test("a browser that stops answering is closed and replaced", async () => {
  const { act, page, log } = fake({ hardTimeoutMs: 30 })
  const answer = page.evaluate
  page.evaluate = () => new Promise(() => {})
  await expect(act({ action: "eval", expression: "while (true) {}" })).rejects.toThrow("The browser stopped responding and was restarted. Open the page again.")
  expect(log.closes).toBe(1)
  page.evaluate = answer
  expect((await act({ action: "eval", expression: "2" })).text).toBe('"2"')
  expect(log.launches).toBe(2)
})

test("a crashed browser is started again on the next action", async () => {
  const { act, log, crash } = fake()
  await act({ action: "snapshot" })
  crash()
  await act({ action: "snapshot" })
  expect(log.launches).toBe(2)
  expect(log.contexts).toHaveLength(2)
})

test("a page's title is cut short and an oversized screenshot is replaced by a note", async () => {
  const { act, page } = fake()
  const scripts: string[] = []
  const answer = page.evaluate
  page.evaluate = (script) => (scripts.push(script), answer(script))
  await act({ action: "navigate", url: "http://shop.test/" })
  expect(scripts).toEqual([expect.stringMatching(/try \{\s+return String\(document\.title\)\.slice\(0, 200\)\s+\} catch/)])

  const { act: big, log } = fake({ screenshotBytes: 4 * 1024 * 1024 })
  const shot = await big({ action: "screenshot", fullPage: true })
  expect(shot).toEqual({
    text: expect.stringMatching(/^The screenshot is too large to show \(4\.0 MB\)\. Take one of the visible part only\./),
    url: "about:blank",
  })
  expect(log.screenshots).toHaveLength(1)
})
