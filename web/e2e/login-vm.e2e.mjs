import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "ss-login",
  7506,
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const vms = async () => (await t.api(A, "GET", "/api/snapshot")).body.loginVms
    const dialog = A.getByRole("dialog")
    const connected = async () => {
      await dialog.locator("canvas").waitFor({ timeout: 60000 })
      await dialog.getByText(/Connecting to the browser|Reconnecting/).waitFor({ state: "hidden", timeout: 30000 })
    }
    const open = async () => {
      await A.getByRole("button", { name: "Capture sign-in" }).click()
      await dialog.getByRole("heading", { name: "Capture a browser sign-in" }).waitFor()
      await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
      await connected()
    }

    await A.goto(`${t.BASE}/settings/credentials`)
    await open()
    const [vm] = await vms()
    assert(vm, "the sign-in browser is not listed")
    await dialog.getByText(/closes by itself in 1[34]:\d\d/).waitFor()
    assert(await dialog.locator("canvas").evaluate((canvas) => canvas.width >= 640 && canvas.getBoundingClientRect().width > 300), "the browser screen has no size")
    assert(await dialog.getByRole("button", { name: "Save sign-in" }).isDisabled(), "saving should need a name")
    await dialog.getByText("Add at least one site above.").waitFor()
    await dialog.getByLabel("Site to keep").fill("example.com")
    await dialog.getByRole("button", { name: "Add", exact: true }).click()
    await dialog.locator("li", { hasText: "example.com" }).getByText("nothing yet: sign in first").waitFor()

    await A.evaluate(async (id) => {
      const { ticket } = await (await fetch(`/api/login-vms/${id}/ticket`, { method: "POST", headers: { "X-Hortus": "1" } })).json()
      const socket = new WebSocket(`ws://${location.host}/api/login-vms/${id}/vnc`, ["hortus.vnc", ticket])
      await new Promise((done) => (socket.onopen = socket.onerror = done))
    }, vm.id)
    await connected()
    assert((await vms()).length === 1, "the sign-in browser should survive a dropped connection")

    const canvas = dialog.locator("canvas")
    const inScreen = () => A.evaluate(() => !!document.activeElement?.closest("[data-vnc-screen]"))
    const changed = async () => {
      await A.waitForTimeout(1500)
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
    const size = () => canvas.evaluate((c) => ({ remote: c.width, shown: Math.round(c.getBoundingClientRect().width) }))
    const toggle = dialog.getByRole("button", { name: "Actual size" })
    await dialog.getByText("Click the screen or Tab to it to type in it. Press Shift+Esc to move the keyboard back out.").waitFor()
    assert((await dialog.getByRole("button", { name: "Show keyboard" }).count()) === 0, "a mouse and keyboard should not get the on-screen keyboard button")
    assert((await size()).remote === 1280 && (await dialog.getByText("Drag the screen to move around the page.").count()) === 0, `a wide window should start fitted, got ${JSON.stringify(await size())}`)

    await toggle.focus()
    await A.keyboard.press("Shift+Tab")
    assert(await canvas.evaluate((c) => c === document.activeElement), "Shift+Tab from the control after the screen should put the keyboard in the screen")
    assert((await canvas.evaluate((c) => getComputedStyle(c.closest("[data-vnc-screen]").parentElement).boxShadow)) !== "none", "the screen should show a focus ring while it has the keyboard")
    await changed()
    await A.keyboard.press("Control+l")
    await A.keyboard.type("typed with the keyboard only")
    const typed = await changed()
    assert(typed > 3000, `keys typed after tabbing into the screen should reach the remote browser, ${typed} pixels changed`)
    await A.keyboard.press("Shift+Escape")
    assert(!(await inScreen()), "Shift+Escape should move the keyboard out of the screen")
    await A.keyboard.press("Tab")
    const landed = await A.evaluate(() => `${document.activeElement.tagName} ${document.activeElement.getAttribute("aria-label") ?? document.activeElement.textContent.slice(0, 30)}`)
    assert(landed === "BUTTON Remove example.com", `after Shift+Escape, Tab should go to the first control after the screen, got ${landed}`)

    const typeAt = async (x, y, text) => {
      await canvas.click({ position: { x: 600 * ((await size()).shown / 1280), y: 400 * ((await size()).shown / 1280) } })
      await settle()
      await A.keyboard.type("lost")
      const idle = await changed()
      await canvas.click({ position: { x, y } })
      await A.keyboard.type(text)
      return { idle, typed: await changed() }
    }
    const reached = ({ idle, typed }) => typed > 3000 && idle < Math.max(1000, typed / 10)
    const fitted = await typeAt(300, 30, "fit")
    assert(reached(fitted), `fitted: a click on the address bar and typing should reach the remote browser, got ${JSON.stringify(fitted)}`)
    await A.keyboard.press("Shift+Escape")
    await toggle.click()
    await dialog.getByText("Drag the screen to move around the page.").waitFor()
    await A.waitForFunction(() => document.querySelector("[data-vnc-screen] canvas").width < 1280)
    assert(Math.abs((await size()).remote - (await size()).shown) <= 1, `actual size should show the page unscaled, got ${JSON.stringify(await size())}`)
    const actual = await typeAt(400, 63, "actual")
    assert(reached(actual), `actual size: a click on the address bar and typing should reach the remote browser, got ${JSON.stringify(actual)}`)
    await A.keyboard.press("Escape")
    const box = await canvas.boundingBox()
    await changed()
    await A.mouse.move(box.x + 500, box.y + 300)
    await A.mouse.down()
    await A.mouse.move(box.x + 200, box.y + 150, { steps: 10 })
    await A.mouse.up()
    const panned = await changed()
    assert(panned > 20000, `dragging at actual size should move the page, ${panned} pixels changed`)
    await A.keyboard.press("Shift+Escape")
    await dialog.getByRole("button", { name: "Fit to width" }).click()
    await A.waitForFunction(() => document.querySelector("[data-vnc-screen] canvas").width === 1280)

    await canvas.click()
    assert(await inScreen(), "clicking the screen should give it the keyboard")
    await A.keyboard.press("Escape")
    await A.keyboard.press("Shift+Escape")
    assert(!(await inScreen()), "Shift+Escape should move the keyboard out of the screen")
    await A.mouse.click(5, 5)
    await A.waitForTimeout(500)
    assert((await dialog.isVisible()) && (await vms()).length === 1, "Escape in the screen or a click outside should not discard the sign-in browser")
    await dialog.getByLabel("Credential name").fill("example-login")
    await dialog.getByLabel("Description").fill("Example sign-in")
    await dialog.getByRole("button", { name: "Save sign-in" }).click()
    await dialog.getByRole("alert").getByText("There is no sign-in data for those domains.").waitFor()
    assert((await vms()).length === 1, "a refused save should keep the sign-in browser open")
    const ask = A.getByRole("alertdialog")
    await dialog.getByLabel("Credential name").press("Escape")
    await ask.getByText("Discard this sign-in browser?").waitFor()
    await ask.getByRole("button", { name: "Cancel" }).click()
    await ask.waitFor({ state: "hidden" })
    assert((await dialog.isVisible()) && (await vms()).length === 1, "declining to discard should keep the sign-in browser")
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await ask.getByRole("button", { name: "Discard" }).click()
    await dialog.waitFor({ state: "hidden" })
    await A.waitForFunction(async () => (await (await fetch("/api/snapshot")).json()).loginVms.length === 0)
    assert((await t.api(A, "GET", "/api/snapshot")).body.credentials.length === 0, "nothing should have been saved")

    await A.setViewportSize({ width: 380, height: 760 })
    await open()
    await dialog.getByRole("button", { name: "Fit to width" }).waitFor()
    await dialog.getByText("Drag the screen to move around the page.").waitFor()
    await A.waitForFunction(() => document.querySelector("[data-vnc-screen] canvas").width < 1280)
    const phone = await size()
    assert(Math.abs(phone.remote - phone.shown) <= 1 && (await canvas.evaluate((c) => c.getBoundingClientRect().height)) > 300, `a narrow window should start at actual size with a tall screen, got ${JSON.stringify(phone)}`)
    assert(await A.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the dialog should not make the page scroll sideways")
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await ask.getByRole("button", { name: "Discard" }).click()
    await dialog.waitFor({ state: "hidden" })
    await A.waitForFunction(async () => (await (await fetch("/api/snapshot")).json()).loginVms.length === 0)
    await A.setViewportSize({ width: 1360, height: 900 })

    await A.getByRole("button", { name: "Capture sign-in" }).click()
    await dialog.getByLabel(/Page to open first/).fill("not a url")
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await dialog.waitFor({ state: "hidden" })
    assert((await vms()).length === 0, "cancelling before starting should not start a browser")
  },
  { vm: true },
)
