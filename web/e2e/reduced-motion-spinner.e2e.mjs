import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-motion", async (t) => {
  const A = await t.page()
  await A.emulateMedia({ reducedMotion: "reduce" })
  await t.login(A, "admin", ADMIN_PW)
  await A.goto(`${t.BASE}/settings/profile`)
  await A.getByRole("heading", { name: "Profile" }).waitFor()
  await t.stopDaemon()
  const banner = A.getByText("Connection lost. Reconnecting…")
  await banner.waitFor({ timeout: 10000 })
  const animation = await A.locator("div[role=status] svg")
    .first()
    .evaluate((el) => getComputedStyle(el).animationName)
  await t.startDaemon()
  await banner.waitFor({ state: "hidden", timeout: 15000 })
  assert(
    animation === "none",
    `with "reduce motion" turned on, the reconnect banner's spinner (and the shared Spinner component) still spins forever (animation "${animation}"); the Files page already uses motion-reduce:animate-none for the same icon`,
  )
})
