import { createServer } from "node:http"

import { ADMIN_PW, assert, run } from "./lib.mjs"

const fakeProvider = createServer((req, res) => {
  if (req.url === "/models") {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: [{ id: "gpt-5.4", pricing: { prompt: "0.0000025", completion: "0.00001" } }],
      }),
    )
    return
  }
  res.writeHead(404).end("{}")
})

await new Promise((resolve) => fakeProvider.listen(0, "127.0.0.1", resolve))
const fakeUrl = `http://127.0.0.1:${fakeProvider.address().port}`

try {
  await run("price-hint-overflow", async (t) => {
    const page = await t.page("light", { width: 380, height: 800 })
    await t.login(page, "admin", ADMIN_PW)
    const longProvider = "a".repeat(64)
    await t.api(page, "POST", "/api/admin/providers", { name: longProvider, api: "openai_chat", apiKey: "sk-ok", baseUrl: fakeUrl })

    await page.goto(`${t.BASE}/settings/admin/providers`)
    await page.getByRole("heading", { name: "AI & models", exact: true, level: 1 }).waitFor()
    await page.getByRole("button", { name: "Edit Agent model" }).click()
    const dlg = page.getByRole("dialog").first()
    await dlg.getByText("Loaded 1 model from").waitFor()
    await dlg.getByLabel("Choose a loaded model").selectOption("gpt-5.4")
    await dlg.getByText(/Auto-filled from a+/).waitFor()

    const m = await page.evaluate(() => {
      const dialog = document.querySelector("[role=dialog]")
      const body = dialog.querySelector(".overflow-y-auto")
      return {
        dlgSw: dialog.scrollWidth,
        dlgCw: dialog.clientWidth,
        bodySw: body.scrollWidth,
        bodyCw: body.clientWidth,
      }
    })
    assert(
      m.dlgSw <= m.dlgCw + 1 && m.bodySw <= m.bodyCw + 1,
      `Auto-filled price hint with 64-char provider name overflows horizontally at 380px: dialog=${m.dlgSw}/${m.dlgCw}, body=${m.bodySw}/${m.bodyCw}`,
    )
  })
} finally {
  fakeProvider.close()
}
