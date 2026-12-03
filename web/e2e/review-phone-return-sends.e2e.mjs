import { chromium } from "playwright-core"
import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "r26ret",
  8712,
  async (t) => {
    const setup = await t.page()
    await t.login(setup, "admin", ADMIN_PW)
    const me = (await t.api(setup, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(setup, "POST", "/api/workspaces", { name: "phone", ownerKind: "user", ownerId: me.id })).body.id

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
      await A.goto(`${t.BASE}/w/${wid}/new`)
      const composer = A.getByLabel("Message to hortus")
      await composer.tap()
      await A.keyboard.type("Clean up the release branch:")
      await A.keyboard.press("Enter")
      await A.waitForTimeout(1500)
      const sent = /\/s\//.test(new URL(A.url()).pathname)
      const sessions = (await t.api(setup, "GET", "/api/snapshot")).body.sessions.map((s) => s.title)

      assert(
        !sent && sessions.length === 0,
        `on a phone (touch screen, on-screen keyboard) the Return key is the only way to start a new line, but pressing it in the message box sends the message: typing "Clean up the release branch:" and pressing Return to go on to the list of steps started a session with just that first line (${JSON.stringify(sessions)}). A phone user can't write a message with more than one line, and a half-written instruction goes to the agent (which in "Start working" acts on it straight away)`,
      )
    } finally {
      await browser.close()
    }
  },
  { model: true },
)
