import { createServer } from "node:http"

import { ADMIN_PW, assert, run } from "./lib.mjs"

const fakeProvider = createServer((req, res) => {
  if (req.url === "/models") {
    const data = Array.from({ length: 20 }, (_, i) => ({
      id: `openai/model-${String(i + 1).padStart(2, "0")}`,
      context_length: 128000,
      pricing: { prompt: "0.000001", completion: "0.000004" },
    }))
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }))
    return
  }
  res.writeHead(404).end("{}")
})

await new Promise((resolve) => fakeProvider.listen(0, "127.0.0.1", resolve))
const fakeUrl = `http://127.0.0.1:${fakeProvider.address().port}`

try {
  await run("llm-filter-enter", async (t) => {
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    await t.api(page, "POST", "/api/admin/providers", { name: "openrouter", api: "openai_chat", apiKey: "sk-or", baseUrl: fakeUrl })

    await page.goto(`${t.BASE}/settings/admin/providers`)
    await page.getByRole("button", { name: "Edit Agent model" }).click()
    const form = page.getByRole("dialog").first()
    await form.getByLabel("Provider").selectOption("openrouter")
    await form.getByRole("button", { name: "Load models" }).click()
    await form.getByText("Loaded 20 models from openrouter").waitFor()

    const filter = form.getByLabel("Filter loaded models")
    await filter.fill("model-15")
    await filter.press("Enter")
    await new Promise((resolve) => setTimeout(resolve, 250))

    assert(await form.isVisible(), "pressing Enter in the loaded-models filter must not submit and close the dialog")
    const agent = (await t.api(page, "GET", "/api/snapshot")).body.admin.modelPresets[0].models.agent
    assert(agent.provider === "anthropic", `Enter in filter unexpectedly saved provider=${agent.provider} model=${agent.model}`)
  })
} finally {
  fakeProvider.close()
}
