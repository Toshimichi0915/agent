import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "r25-vnckey",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const dialog = A.getByRole("dialog")
    await A.goto(`${t.BASE}/settings/credentials`)
    await A.getByRole("button", { name: "Capture sign-in" }).click()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
    await dialog.locator("canvas").waitFor({ timeout: 60000 })
    await dialog.getByText(/Connecting to the browser|Reconnecting/).waitFor({ state: "hidden", timeout: 30000 })
    await dialog.getByText("Click the screen or Tab to it to type in it. Press Shift+Esc to move the keyboard back out.").waitFor()

    const visited = []
    let reached = false
    for (const key of ["Tab", "Shift+Tab"]) {
      for (let i = 0; i < 15 && !reached; i++) {
        await A.keyboard.press(key)
        const where = await A.evaluate(() => {
          const e = document.activeElement
          return {
            inside: !!e?.closest("[data-vnc-screen]"),
            name: `${e?.tagName} ${e?.getAttribute("aria-label") || e?.id || (e?.textContent ?? "").trim().slice(0, 30)}`,
          }
        })
        visited.push(where.name)
        reached = where.inside
      }
    }

    assert(
      reached,
      `the sign-in browser screen can't be reached with the keyboard: Tab and Shift+Tab only visit ${[...new Set(visited)].join(" / ")}. The noVNC canvas has tabindex=-1 and its host has none, so someone who can't use a mouse has no way to type their password into the sign-in browser, although the dialog offers Shift+Esc to move the keyboard back out of it.`,
    )
  },
  { vm: true },
)
