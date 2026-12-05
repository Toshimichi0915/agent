import { createServer } from "node:http"

import { ADMIN_PW, assert, run } from "./lib.mjs"

const fakeProvider = createServer((req, res) => {
  if (req.url === "/models") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "gpt-5.4" }] }))
    return
  }
  res.writeHead(404).end("{}")
})

await new Promise((resolve) => fakeProvider.listen(0, "127.0.0.1", resolve))
const fakeUrl = `http://127.0.0.1:${fakeProvider.address().port}`

try {
  await run("llm-model-dialog-overflow", async (t) => {
    const page = await t.page("light", { width: 380, height: 800 })
    await t.login(page, "admin", ADMIN_PW)
    const okName = "a".repeat(64)
    const badName = "b".repeat(64)
    await t.api(page, "POST", "/api/admin/providers", { name: okName, api: "openai_chat", apiKey: "sk-ok", baseUrl: fakeUrl })
    await t.api(page, "POST", "/api/admin/providers", { name: badName, api: "openai_chat", apiKey: "sk-bad", baseUrl: "http://127.0.0.1:1" })

    await page.goto(`${t.BASE}/settings/admin/providers`)
    await page.getByRole("heading", { name: "AI & models", exact: true, level: 1 }).waitFor()
    await page.getByRole("button", { name: "Edit Safety check (fast screen) model" }).click()
    const dlg = page.getByRole("dialog").first()
    await dlg.getByText("Configure Safety check (fast screen)").waitFor()

    const checkNoOverflow = async (label) => {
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
        `${label} overflows horizontally at 380px: dialog=${m.dlgSw}/${m.dlgCw}, body=${m.bodySw}/${m.bodyCw}`,
      )
    }

    // 1. Loaded-models status line with a 64-character provider name
    await dlg.getByLabel("Provider").selectOption(okName)
    await dlg.getByRole("button", { name: "Load models" }).click()
    await dlg.getByRole("status").waitFor()
    await checkNoOverflow("Loaded models status")

    // 2. Load-models error alert with a 64-character provider name
    await dlg.getByLabel("Provider").selectOption(badName)
    await dlg.getByRole("button", { name: "Load models" }).click()
    await dlg.getByRole("alert").waitFor()
    await checkNoOverflow("Load models error alert")

    // 3. Low-budget reasoning warning Callout with a long unbroken model ID
    await dlg.getByLabel("Model ID").fill(`anthropic/claude-opus-5-5_${"z".repeat(80)}`)
    await dlg.getByText(/likely to be used up by reasoning/).waitFor()
    await checkNoOverflow("Reasoning warning callout")
  })
} finally {
  fakeProvider.close()
}
