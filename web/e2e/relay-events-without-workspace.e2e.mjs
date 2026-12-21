import { ADMIN_PW, assert, run } from "./lib.mjs"

run(
  "relay-events-without-workspace",
  async (t) => {
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    await page.goto(`${t.BASE}/settings/notifications`)
    await page.getByRole("button", { name: "Add channel" }).click()
    const events = await page.getByRole("group", { name: "Events" }).innerText()
    assert(
      events.includes("Relay problem"),
      `a System Admin in no workspace is told about problems with the Relay, so they should be able to choose that:\n${events}`,
    )
  },
  { relay: true },
)
