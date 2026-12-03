import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "u3-lvmrep",
  7544,
  async (t) => {
    const open = async (P) => {
      await P.goto(`${t.BASE}/settings/credentials`)
      await P.getByRole("button", { name: "Capture sign-in" }).click()
      const dialog = P.getByRole("dialog")
      await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
      await dialog.locator("canvas").waitFor({ timeout: 60000 })
      return dialog
    }
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const first = await open(A)
    const B = await t.page()
    await t.login(B, "admin", ADMIN_PW)
    await B.goto(`${t.BASE}/settings/credentials`)
    await B.getByRole("button", { name: "Capture sign-in" }).click()
    const startText = await B.getByRole("dialog").innerText()
    await B.getByRole("dialog").getByRole("button", { name: "Open sign-in browser" }).click()
    await B.getByRole("dialog").locator("canvas").waitFor({ timeout: 60000 })
    await first.getByText("The sign-in browser has closed").first().waitFor({ timeout: 30000 })
    const text = await first.innerText()
    assert(
      /another|newer|one sign-in browser at a time|only one/i.test(text) || /another|already|closes the one|only one/i.test(startText),
      `starting a sign-in browser in a second tab silently closes the one in the first tab: the second dialog does not warn about it, and the first tab blames a timeout or access change ("${text.match(/Sign-in browsers close[^.]*\./)?.[0]}") instead of saying a newer sign-in browser replaced it. First dialog:\n${text}`,
    )
  },
  { vm: true },
)
