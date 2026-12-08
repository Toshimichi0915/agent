import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-badge", async (t) => {
  const A = await t.page("dark")
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const bob = await t.addUser(A, "bob")
  const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
  await t.api(A, "PUT", `/api/groups/${gid}/members/${me.id}`, { isAdmin: true })
  await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: false })
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "shared", ownerKind: "group", ownerId: gid })).body.id
  const cred = {
    kind: "env",
    name: "tok",
    description: "",
    confidentiality: "PRIVATE",
    acl: [{ kind: "group", id: gid }],
    env: [{ key: "T", value: "x", secret: true }],
  }
  const cid = (await t.api(A, "POST", "/api/credentials", { ...cred, scope: "global" })).body.id
  await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${cid}`)
  await t.api(A, "PUT", `/api/credentials/${cid}`, { ...cred, acl: [{ kind: "user", id: me.id }], env: [{ key: "T", value: null, secret: true }] })
  await A.goto(`${t.BASE}/inbox`)
  const badge = A.locator('[data-sidebar="menu-badge"]')
  await badge.waitFor()
  const ratio = await badge.evaluate((el) => {
    const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
    const rgb = (s) => {
      c.clearRect(0, 0, 1, 1)
      c.fillStyle = s
      c.fillRect(0, 0, 1, 1)
      return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3)
    }
    const lum = (v) =>
      v.map((x) => ((x /= 255) <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)).reduce((a, x, i) => a + x * [0.2126, 0.7152, 0.0722][i], 0)
    const cs = getComputedStyle(el)
    const [a, b] = [lum(rgb(cs.color)), lum(rgb(cs.backgroundColor))]
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  })
  assert(
    ratio >= 4.5,
    `in the dark theme the sidebar's unread count is white text on light green with a contrast ratio of ${ratio.toFixed(2)}:1 (WCAG AA needs 4.5:1 for this 11px text)`,
  )
})
