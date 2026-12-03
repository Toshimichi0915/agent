import { chromium } from "playwright-core"
import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "r27rck",
  8750,
  async (t) => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true })
    try {
      const context = await browser.newContext({ viewport: { width: 380, height: 760 }, isMobile: true, hasTouch: true })
      const P = await context.newPage()
      P.on("pageerror", (e) => t.errors.push(`pageerror: ${e.message}`))
      await P.goto(`${t.BASE}/login`)
      await P.getByLabel("Username").fill("admin")
      await P.getByLabel("Password").fill(ADMIN_PW)
      await P.getByRole("button", { name: "Sign in", exact: true }).tap()
      await P.waitForURL((u) => !u.pathname.startsWith("/login"))
      const dialog = P.getByRole("dialog")
      const canvas = dialog.locator("canvas")
      const active = () => P.evaluate(() => document.activeElement.getAttribute("aria-label") ?? document.activeElement.tagName)
      const connected = async () => {
        await canvas.waitFor({ timeout: 60000 })
        await dialog.getByText(/Connecting to the browser|Reconnecting/).waitFor({ state: "hidden", timeout: 30000 })
      }
      await P.goto(`${t.BASE}/settings/credentials`)
      await P.getByRole("button", { name: "Capture sign-in" }).tap()
      await dialog.getByRole("button", { name: "Open sign-in browser" }).tap()
      await connected()
      await dialog.getByRole("button", { name: "Show keyboard" }).tap()
      assert((await active()) === "Type into the sign-in browser", `Show keyboard should focus the typing field, got ${await active()}`)
      await canvas.tap({ position: { x: 150, y: 300 } })
      assert((await active()) === "Type into the sign-in browser", `before any reconnect a tap on the screen keeps the keyboard open, got ${await active()}`)

      const vm = (await P.evaluate(async () => (await (await fetch("/api/snapshot", { headers: { "X-Hortus": "1" } })).json()).loginVms))[0]
      await P.evaluate(async (id) => {
        const { ticket } = await (await fetch(`/api/login-vms/${id}/ticket`, { method: "POST", headers: { "X-Hortus": "1" } })).json()
        const socket = new WebSocket(`ws://${location.host}/api/login-vms/${id}/vnc`, ["hortus.vnc", ticket])
        await new Promise((done) => (socket.onopen = socket.onerror = done))
      }, vm.id)
      await dialog.getByText(/Reconnecting/).waitFor({ timeout: 10000 }).catch(() => {})
      await connected()
      assert((await active()) === "Type into the sign-in browser", `the typing field should still have focus after the reconnect, got ${await active()}`)
      await canvas.tap({ position: { x: 150, y: 300 } })
      const after = await active()
      assert(
        after === "Type into the sign-in browser",
        `on a phone, after the sign-in browser's connection dropped and came back (as happens when the person switches to their authenticator or password app and returns), a tap on the screen to pick the next field moves focus from the typing field to the <${after}>, so the on-screen keyboard closes and the person has to find "Show keyboard" again; before the reconnect the same tap kept the keyboard open (the reconnected viewer is created with focusOnClick back on while the typing field still has focus)`,
      )
    } finally {
      await browser.close()
    }
  },
  { vm: true },
)
