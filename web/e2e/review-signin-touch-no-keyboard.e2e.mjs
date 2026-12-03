import { chromium } from "playwright-core"
import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "r26kbd",
  8710,
  async (t) => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true })
    try {
      const context = await browser.newContext({ viewport: { width: 380, height: 760 }, isMobile: true, hasTouch: true })
      const A = await context.newPage()
      A.on("pageerror", (e) => t.errors.push(`pageerror: ${e.message}`))
      await A.goto(`${t.BASE}/login`)
      await A.getByLabel("Username").fill("admin")
      await A.getByLabel("Password").fill(ADMIN_PW)
      await A.getByRole("button", { name: "Sign in", exact: true }).tap()
      await A.waitForURL((u) => !u.pathname.startsWith("/login"))
      const dialog = A.getByRole("dialog")
      await A.goto(`${t.BASE}/settings/credentials`)
      await A.getByRole("button", { name: "Capture sign-in" }).tap()
      await dialog.getByRole("button", { name: "Open sign-in browser" }).tap()
      const canvas = dialog.locator("canvas")
      await canvas.waitFor({ timeout: 60000 })
      await dialog.getByText(/Connecting to the browser|Reconnecting/).waitFor({ state: "hidden", timeout: 30000 })
      await dialog.getByRole("button", { name: "Fit to width" }).waitFor()

      await canvas.tap({ position: { x: 150, y: 40 } })
      await A.waitForTimeout(300)
      const focused = await A.evaluate(() => {
        const e = document.activeElement
        return { tag: e?.tagName.toLowerCase(), editable: !!e && (e.matches("input:not([type=button]):not([type=checkbox]):not([type=radio]), textarea, [contenteditable=''], [contenteditable=true]") || e.isContentEditable) }
      })
      const keyboardButton = await dialog.getByRole("button", { name: /keyboard/i }).count()

      assert(
        focused.editable || keyboardButton > 0,
        `on a phone (380 px, touch screen, no hardware keyboard) the dialog opens the sign-in browser at actual size and lets the person pan it by dragging, but tapping the screen only focuses a <${focused.tag}> that is not a text field and there is no "show keyboard" control, so the phone's on-screen keyboard never opens and there is no way to type the username, password or 2FA code into the site; the dialog's hint even says "Click the screen or Tab to it to type in it"`,
      )
    } finally {
      await browser.close()
    }
  },
  { vm: true },
)
