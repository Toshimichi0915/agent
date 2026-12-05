import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("toggle-focus-lost", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me.id
  const W = (await t.api(A, "POST", "/api/workspaces", { name: "ws1", ownerKind: "user", ownerId: me })).body.id
  await t.api(A, "POST", "/api/credentials", {
    scope: `user:${me}`,
    kind: "env",
    name: "tok-a",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [{ key: "A", value: "v", secret: true }],
  })
  await A.goto(`${t.BASE}/settings/workspace/${W}/resources`)
  const sw = A.getByLabel("Use tok-a on this workspace")
  await sw.focus()
  await A.keyboard.press("Space")
  await A.locator("li[data-swipe-direction]", { hasText: "tok-a turned on" }).waitFor()
  await A.waitForTimeout(300)
  const focused = await A.evaluate(() => `${document.activeElement?.tagName} ${document.activeElement?.getAttribute("aria-label") ?? ""}`.trim())
  assert(
    focused.includes("Use tok-a"),
    `after toggling a workspace Access switch with the keyboard, focus is on "${focused}" instead of the switch: every switch is disabled while the request runs, which blurs the focused one, so keyboard and screen-reader users are thrown back to the top of the page`,
  )
})
