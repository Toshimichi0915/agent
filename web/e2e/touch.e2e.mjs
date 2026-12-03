import { run, assert, ADMIN_PW } from "./lib.mjs"
import { say } from "./fake-model.mjs"

await run(
  "ss-touch",
  8714,
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const shortcuts = async (page) => {
      await page.keyboard.press("Control+/")
      const text = (await page.getByRole("dialog", { name: "Keyboard shortcuts" }).innerText()).replace(/\n+/g, " ")
      await page.keyboard.press("Escape")
      return text
    }

    await A.goto(`${t.BASE}/w/${wid}/new`)
    assert((await A.getByLabel("Message to hortus").getAttribute("enterkeyhint")) === "send", "with a mouse and keyboard the Return key should be labelled as sending")
    assert(/Send message Enter New line in a message Shift Enter/.test(await shortcuts(A)), `with a keyboard the shortcuts should list Enter to send, got: ${await shortcuts(A)}`)

    const P = await (await A.context().browser().newContext({ isMobile: true, hasTouch: true, viewport: { width: 380, height: 760 }, storageState: await A.context().storageState() })).newPage()
    P.on("pageerror", (e) => t.errors.push(`pageerror: ${e.message}`))
    await P.goto(`${t.BASE}/w/${wid}/new`)
    const box = P.getByLabel("Message to hortus")
    assert((await box.getAttribute("enterkeyhint")) === "enter", "on a phone the Return key should be labelled as a new line")
    await box.tap()
    await P.keyboard.type("Line one")
    await P.keyboard.press("Enter")
    await P.keyboard.type("line two")
    assert((await box.inputValue()) === "Line one\nline two" && !/\/s\//.test(P.url()), `on a phone Return should start a new line, got ${JSON.stringify(await box.inputValue())} at ${P.url()}`)
    const listed = await shortcuts(P)
    assert(/New line in a message Enter/.test(listed) && !/Send message|Shift Enter/.test(listed), `on a phone the shortcuts should not promise Enter to send, got: ${listed}`)
    t.model.push(say("Noted."))
    await P.getByRole("button", { name: "Send message" }).tap()
    await P.waitForURL(/\/s\//)
    await P.locator("#conversation").getByText("line two").first().waitFor()
    await P.getByText("Noted.").first().waitFor()
    await box.tap()
    await P.keyboard.type("more")
    await P.keyboard.press("Enter")
    assert((await box.inputValue()) === "more\n", `in a session Return should also start a new line on a phone, got ${JSON.stringify(await box.inputValue())}`)

    const dialog = P.getByRole("dialog")
    const canvas = dialog.locator("canvas")
    const active = () => P.evaluate(() => document.activeElement.getAttribute("aria-label") ?? document.activeElement.tagName)
    const changed = async () => {
      await P.waitForTimeout(1500)
      return canvas.evaluate((c) => {
        const now = c.getContext("2d").getImageData(0, 0, c.width, c.height).data
        const before = window.__shot
        window.__shot = now
        if (before?.length !== now.length) return -1
        let count = 0
        for (let i = 0; i < now.length; i += 4) if (before[i] !== now[i] || before[i + 1] !== now[i + 1] || before[i + 2] !== now[i + 2]) count++
        return count
      })
    }
    const settle = async () => {
      for (let i = 0; i < 10 && (await changed()) > 200; i++);
    }
    await P.goto(`${t.BASE}/settings/credentials`)
    await P.getByRole("button", { name: "Capture sign-in" }).tap()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).tap()
    await canvas.waitFor({ timeout: 60000 })
    await dialog.getByText(/Connecting to the browser|Reconnecting/).waitFor({ state: "hidden", timeout: 30000 })
    await dialog.getByText("Tap “Show keyboard” to type in the screen.").waitFor()
    assert((await dialog.getByText(/Click the screen or Tab/).count()) === 0, "a touch screen should not be told to click or Tab")
    await P.waitForFunction(() => document.querySelector("[data-vnc-screen] canvas").width < 1280)
    await canvas.tap({ position: { x: 200, y: 63 } })
    await dialog.getByRole("button", { name: "Show keyboard" }).tap()
    assert((await active()) === "Type into the sign-in browser", `"Show keyboard" should put the keyboard in a text field, got ${await active()}`)
    await settle()
    await P.keyboard.type("Ab@1")
    const typed = await changed()
    assert(typed > 1500, `what is typed in the field should reach the remote browser, ${typed} pixels changed`)
    assert((await dialog.getByLabel("Type into the sign-in browser").inputValue()) === "", "the typing field should stay empty")
    await P.keyboard.press("Backspace")
    const erased = await changed()
    assert(erased > 20, `Backspace should reach the remote browser, ${erased} pixels changed`)
    await canvas.tap({ position: { x: 150, y: 300 } })
    assert((await active()) === "Type into the sign-in browser", `a tap on the screen should keep the on-screen keyboard open, got ${await active()}`)
    await canvas.tap({ position: { x: 200, y: 63 } })
    await P.keyboard.type("example.com")
    await settle()
    await P.keyboard.press("Enter")
    const entered = await changed()
    assert(entered > 1500, `Return should reach the remote browser, ${entered} pixels changed`)
    await dialog.getByLabel("Site to keep").tap()
    await canvas.tap({ position: { x: 150, y: 300 } })
    assert((await active()) === "CANVAS", `after leaving the typing field a tap should focus the screen again, got ${await active()}`)
  },
  { vm: true, model: true },
)
