import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "r25-vncphone",
  8666,
  async (t) => {
    const A = await t.page("light", { width: 380, height: 760 })
    await t.login(A, "admin", ADMIN_PW)
    const dialog = A.getByRole("dialog")
    await A.goto(`${t.BASE}/settings/credentials`)
    await A.getByRole("button", { name: "Capture sign-in" }).click()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
    const canvas = dialog.locator("canvas")
    await canvas.waitFor({ timeout: 60000 })
    await dialog.getByText(/Connecting to the browser|Reconnecting/).waitFor({ state: "hidden", timeout: 30000 })
    const size = await canvas.evaluate((c) => ({ remote: c.width, shown: Math.round(c.getBoundingClientRect().width) }))
    const scale = size.shown / size.remote
    const scrollable = await canvas.evaluate((c) => {
      for (let e = c.parentElement; e; e = e.parentElement) if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "hidden") return true
      return false
    })
    assert(
      scale >= 0.6 || scrollable,
      `on a 380 px wide screen the sign-in browser's ${size.remote} px wide page is squeezed into ${size.shown} px (${Math.round(scale * 100)}% of its size) with no way to zoom or pan, so the sign-in page's text and fields are a few pixels tall and nobody can read the site or hit its password field to sign in`,
    )
  },
  { vm: true },
)
