import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-dcontrast", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/settings/workspace/${wid}/danger`)
  const button = A.getByRole("button", { name: "Delete workspace" })
  await button.waitFor()
  const ratio = await button.evaluate((el) => {
    const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
    const rgba = (s) => {
      c.clearRect(0, 0, 1, 1)
      c.fillStyle = s
      c.fillRect(0, 0, 1, 1)
      const d = c.getImageData(0, 0, 1, 1).data
      return [d[0], d[1], d[2], d[3] / 255]
    }
    const over = (top, bottom) => [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3]))
    const lum = (v) =>
      v.map((x) => ((x /= 255) <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)).reduce((a, x, i) => a + x * [0.2126, 0.7152, 0.0722][i], 0)
    const page = rgba(getComputedStyle(el.parentElement).backgroundColor)
    const bg = over(rgba(getComputedStyle(el).backgroundColor), page[3] ? page : [255, 255, 255, 1])
    const [a, b] = [lum(rgba(getComputedStyle(el).color).slice(0, 3)), lum(bg)]
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  })
  assert(
    ratio >= 4.5,
    `the "destructive" button style (used for "Delete workspace" and every destructive confirm button) has a text contrast of ${ratio.toFixed(2)}:1 in the light theme; WCAG AA needs 4.5:1`,
  )
})
