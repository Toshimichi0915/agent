import { createServer } from "node:http"

import { ADMIN_PW, assert, run } from "./lib.mjs"

const fakeProvider = createServer((req, res) => {
  if (req.url === "/models") {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ data: [{ id: "demo/model", pricing: { prompt: "0.000004", completion: "0.00002" } }] }))
    return
  }
  res.writeHead(404).end("{}")
})

await new Promise((resolve) => fakeProvider.listen(0, "127.0.0.1", resolve))
const fakeUrl = `http://127.0.0.1:${fakeProvider.address().port}`

try {
  await run("rcp-foc", async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    await t.api(A, "POST", "/api/admin/providers", { name: "gw", api: "openai_chat", apiKey: "sk-gw", baseUrl: fakeUrl })
    await A.goto(`${t.BASE}/settings/admin/providers`)
    await A.getByRole("button", { name: "Edit Agent model" }).click()
    const form = A.getByRole("dialog").first()
    await form.getByText("Loaded 1 model from gw").waitFor()
    await form.getByLabel("Choose a loaded model").selectOption("demo/model")

    await form.getByLabel("Cache read $/1M tokens (optional)").fill("0.2")
    const reset = form.getByRole("button", { name: "Reset to loaded price" })
    await reset.focus()
    await A.keyboard.press("Enter")
    await reset.waitFor({ state: "hidden" })

    const active = await A.evaluate(() => ({
      tag: document.activeElement?.tagName,
      id: document.activeElement?.id,
      role: document.activeElement?.getAttribute("role"),
    }))
    assert(
      active.id === "mr-in-usd",
      `activating "Reset to loaded price" with the keyboard should move focus to the Input price field (#mr-in-usd), not drop it to ${JSON.stringify(active)}`,
    )
  })
} finally {
  fakeProvider.close()
}
