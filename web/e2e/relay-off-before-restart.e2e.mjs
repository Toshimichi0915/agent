import { writeFileSync } from "node:fs"

import { createFakeCa } from "../../test/fake-ca.ts"
import { startFakeRelay } from "../../test/fake-relay.ts"
import { APPS_DOMAIN, CONSOLE_HOST, RELAY_TOKEN } from "./fake-internet.mjs"
import { ADMIN_PW, assert, hortus, run } from "./lib.mjs"

await run("relay-off-before-restart", async (t) => {
  const relay = await startFakeRelay(await createFakeCa())
  relay.tokens = [RELAY_TOKEN]
  relay.enrollment = { instance_id: "demo", console_host: CONSOLE_HOST, web_base_domain: APPS_DOMAIN }
  writeFileSync(`${t.HOME}/relay-ca.pem`, relay.ca)
  const page = await t.page()
  await t.login(page, "admin", ADMIN_PW)
  await hortus(t.HOME, ["relay", "enroll", "--endpoint", relay.endpoint, "--ca", `${t.HOME}/relay-ca.pem`, "--token"], `${RELAY_TOKEN}\ny\ny\n`)

  await page.goto(`${t.BASE}/settings/admin/relay`)
  await page.getByText("Restart hortusd to start using the relay").waitFor()
  await page.getByRole("switch", { name: "Use the relay" }).click()
  const turnOff = page.getByRole("alertdialog").getByRole("button", { name: "Turn off" })
  const isOff = page.locator("#relay-on[aria-checked=false]")
  await turnOff.or(isOff).waitFor()
  if (await turnOff.count()) await turnOff.click()
  await isOff.waitFor()

  const main = page.locator("#main")
  const says = await main.innerText()
  assert(
    !says.includes(`everyone signs in again there`),
    `with the relay off, nobody can open https://${CONSOLE_HOST}, so the page shouldn't say that people sign in there after the restart:\n${says.slice(0, 900)}`,
  )
  assert(says.includes("console.base_url"), `the page should say how to keep the Console reachable without the relay:\n${says.slice(0, 900)}`)
  await relay.stop()
})
