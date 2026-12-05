import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { stripVTControlCharacters } from "node:util"
import type { Browser, BrowserContext, Page } from "playwright-core"

import { keepEnds, type BrowserAction, type ExecMethods, type PageSnapshot } from "../shared/exec.ts"

type Result = ExecMethods["browser"]["result"]
type Session = { context: BrowserContext; state: string }
export type BrowserOptions = { storageStatePath: string; launch: () => Promise<Browser>; hardTimeoutMs?: number }

const VIEWPORT = { width: 1280, height: 800 }
const ACTION_TIMEOUT_MS = 15_000
const NAVIGATION_TIMEOUT_MS = 30_000
const SETTLE_DELAY_MS = 250
const SETTLE_TIMEOUT_MS = 5000
const HARD_TIMEOUT_MS = 60_000
const KEEP_BYTES = 512 * 1024
const MAX_SCREENSHOT_HEIGHT = 8000
const MAX_SCREENSHOT_BYTES = 3.5 * 1024 * 1024
const MAX_TITLE_CHARS = 200
const TITLE_SCRIPT = `(() => {
  try {
    return String(document.title).slice(0, ${MAX_TITLE_CHARS})
  } catch {
    return ""
  }
})()`

const SNAPSHOT_SCRIPT = `(() => {
  const unique = (selector) => document.querySelectorAll(selector).length === 1
  const selectorOf = (element) => {
    const parts = []
    for (let node = element; node; node = node.parentElement) {
      const tag = CSS.escape(node.localName)
      const id = node.id && "#" + CSS.escape(node.id)
      if (id && unique(id)) return [id, ...parts].join(" > ")
      const name = node === element && node.getAttribute("name")
      const named = name && tag + '[name="' + CSS.escape(name) + '"]'
      if (named && unique(named)) return named
      const twins = node.parentElement ? [...node.parentElement.children].filter((child) => child.localName === node.localName) : []
      parts.unshift(twins.length > 1 ? tag + ":nth-of-type(" + (twins.indexOf(node) + 1) + ")" : tag)
    }
    return parts.join(" > ")
  }
  const clean = (text) => String(text ?? "").replace(/\\s+/g, " ").trim().slice(0, 4000)
  const interactive = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=""], [contenteditable=true], [role=button], [role=link], [role=checkbox], [role=radio], [role=tab], [role=menuitem], [role=option], [role=switch], [role=textbox], [role=combobox]'
  const elements = []
  for (const element of document.querySelectorAll(interactive)) {
    if (elements.length >= 300) break
    if (!element.checkVisibility({ visibilityProperty: true })) continue
    const type = element.localName === "input" ? element.type : ""
    const toggle = type === "checkbox" || type === "radio"
    const button = type === "submit" || type === "button" || type === "reset"
    elements.push({
      selector: selectorOf(element),
      kind: element.getAttribute("role") ?? (type ? "input:" + type : element.localName),
      label: clean(element.getAttribute("aria-label") || element.labels?.[0]?.innerText || element.placeholder || (button ? element.value : element.innerText) || element.title || element.alt || element.getAttribute("name")),
      value: toggle ? (element.checked ? "checked" : "unchecked") : type === "password" || button ? "" : clean(element.localName === "select" ? element.selectedOptions[0]?.label : element.value),
    })
  }
  const body = (document.body?.innerText ?? "").trim()
  const cut = body.length > 400000
  return { title: ${TITLE_SCRIPT}, text: cut ? body.slice(0, 200000) + body.slice(-200000) : body, omittedBytes: cut ? new TextEncoder().encode(body.slice(200000, -200000)).length : 0, elements }
})()`

export async function launchChromium(): Promise<Browser> {
  const { chromium } = await import("playwright-core")
  return chromium.launch({ channel: "chromium", headless: true, chromiumSandbox: true })
}

export const userAgent = (version: string) =>
  `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version.split(".")[0]}.0.0.0 Safari/537.36`

function plain(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  const first = stripVTControlCharacters(message)
    .split("\n")[0]!
    .replace(/^[A-Za-z]+\.[A-Za-z]+: /, "")
  return new Error(first.replace(/^Error: /, "") || "The browser action failed.")
}

async function orTimeout<T>(work: Promise<T>, message: string): Promise<T> {
  try {
    return await work
  } catch (error) {
    throw (error as Error).name === "TimeoutError" ? new Error(message) : error
  }
}

const clipTitle = (title: unknown) => String(title ?? "").slice(0, MAX_TITLE_CHARS)
const titleOf = async (page: Page) => clipTitle(await page.evaluate(TITLE_SCRIPT))

export function createBrowser(options: BrowserOptions) {
  let browser: Promise<Browser> | undefined
  let session: Session | undefined
  let stale = false
  let queue: Promise<unknown> = Promise.resolve()

  const savedState = () => {
    try {
      return readFileSync(options.storageStatePath, "utf8")
    } catch {
      return ""
    }
  }

  function launched(): Promise<Browser> {
    if (browser) return browser
    const starting = options.launch()
    const forget = () => {
      if (browser !== starting) return
      browser = undefined
      session = undefined
    }
    starting.then((ready) => ready.on("disconnected", forget), forget)
    return (browser = starting)
  }

  async function currentPage(): Promise<Page> {
    if (stale) {
      stale = false
      const old = session
      if (old && savedState() !== old.state) {
        session = undefined
        await old.context.close().catch(() => {})
      }
    }
    if (!session) {
      const ready = await launched()
      const state = savedState()
      const context = await ready
        .newContext({ viewport: VIEWPORT, userAgent: userAgent(ready.version()), storageState: state ? JSON.parse(state) : undefined })
        .catch((error) => {
          throw new Error(`The browser could not load this session's saved sign-ins: ${plain(error).message}`)
        })
      context.setDefaultTimeout(ACTION_TIMEOUT_MS)
      context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS)
      session = { context, state }
    }
    return session.context.pages().at(-1) ?? session.context.newPage()
  }

  async function settled(): Promise<{ page: Page; title: string }> {
    await sleep(SETTLE_DELAY_MS)
    const page = await currentPage()
    await page.waitForLoadState("load", { timeout: SETTLE_TIMEOUT_MS }).catch(() => {})
    return { page, title: await titleOf(page).catch(() => "") }
  }

  async function perform(action: BrowserAction): Promise<Result> {
    const page = await currentPage()
    const missing = (selector: string) =>
      `Nothing usable on the page matched ${selector} within ${ACTION_TIMEOUT_MS / 1000} seconds. Take a snapshot to see what is there.`
    switch (action.action) {
      case "navigate": {
        const response = await orTimeout(
          page.goto(action.url, { waitUntil: "load" }),
          `The page did not finish loading within ${NAVIGATION_TIMEOUT_MS / 1000} seconds.`,
        ).catch(async (error) => {
          await settled()
          throw error
        })
        return { text: `Opened "${await titleOf(page)}"${response ? ` (HTTP ${response.status()})` : ""}.`, url: page.url() }
      }
      case "click": {
        await orTimeout(page.locator(action.selector).first().click(), missing(action.selector))
        const after = await settled()
        return { text: `Clicked ${action.selector}. The page is now "${after.title}".`, url: after.page.url() }
      }
      case "type": {
        const target = page.locator(action.selector).first()
        await orTimeout(target.fill(action.text), missing(action.selector))
        if (action.submit) await target.press("Enter")
        const after = await settled()
        return { text: `Typed into ${action.selector}${action.submit ? " and pressed Enter" : ""}. The page is now "${after.title}".`, url: after.page.url() }
      }
      case "eval": {
        const value: unknown = await page.evaluate(action.expression)
        return { ...keepEnds(JSON.stringify(value, null, 2) ?? "undefined", KEEP_BYTES), url: page.url() }
      }
      case "snapshot": {
        const snapshot = (await page.evaluate(SNAPSHOT_SCRIPT)) as PageSnapshot
        return { text: "", url: page.url(), page: { ...snapshot, title: clipTitle(snapshot.title) } }
      }
      case "screenshot": {
        const height = action.fullPage ? ((await page.evaluate("document.documentElement.scrollHeight")) as number) : 0
        const clip = height > MAX_SCREENSHOT_HEIGHT ? { x: 0, y: 0, width: 16384, height: MAX_SCREENSHOT_HEIGHT } : undefined
        const png = await page.screenshot({ type: "png", fullPage: action.fullPage, clip })
        const note = clip ? ` (the first ${MAX_SCREENSHOT_HEIGHT} of ${height} pixels)` : ""
        if (png.length > MAX_SCREENSHOT_BYTES) {
          return {
            text: `The screenshot is too large to show (${(png.length / 1024 / 1024).toFixed(1)} MB).${action.fullPage ? " Take one of the visible part only." : ""} A snapshot gives the page's text instead.`,
            url: page.url(),
          }
        }
        return { text: `Screenshot of "${await titleOf(page)}"${note}.`, url: page.url(), png: png.toString("base64") }
      }
    }
  }

  function bounded(work: Promise<Result>): Promise<Result> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const hung = browser
        browser = undefined
        session = undefined
        void hung?.then((ready) => ready.close()).catch(() => {})
        reject(new Error("The browser stopped responding and was restarted. Open the page again."))
      }, options.hardTimeoutMs ?? HARD_TIMEOUT_MS)
      work.then(resolve, reject).finally(() => clearTimeout(timer))
    })
  }

  return {
    storageChanged(): void {
      stale = true
    },
    handle(action: BrowserAction, signal: AbortSignal): Promise<Result> {
      const cancelled = () => new Error("cancelled")
      const work = queue.then(() => (signal.aborted ? Promise.reject(cancelled()) : bounded(perform(action))))
      queue = work.catch(() => {})
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(cancelled()), { once: true })
        work.then(resolve, (error) => reject(plain(error)))
      })
    },
  }
}
