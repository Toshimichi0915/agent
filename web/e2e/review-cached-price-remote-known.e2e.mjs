import { createServer } from "node:http"

import { ADMIN_PW, assert, run } from "./lib.mjs"

const fakeProvider = createServer((req, res) => {
  if (req.url === "/models") {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: [
          {
            id: "openai/gpt-4o",
            context_length: 128000,
            pricing: { prompt: "0.0000025", completion: "0.00001", input_cache_write: "0.000003125" },
          },
          {
            id: "openai/gpt-5.4",
            context_length: 400000,
            pricing: {
              prompt: "0.00000125",
              completion: "0.00001",
              input_cache_read: "0.000000125",
              input_cache_write: "0.0000015625",
            },
          },
        ],
      }),
    )
    return
  }
  res.writeHead(404).end("{}")
})

await new Promise((resolve) => fakeProvider.listen(0, "127.0.0.1", resolve))
const fakeUrl = `http://127.0.0.1:${fakeProvider.address().port}`

try {
  await run("rcp-rem", async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    await t.api(A, "POST", "/api/admin/providers", { name: "gw", api: "openai_responses", apiKey: "sk-gw", baseUrl: fakeUrl })

    await A.goto(`${t.BASE}/settings/admin/providers`)
    await A.getByRole("button", { name: "Edit Agent model" }).click()
    const form = A.getByRole("dialog").first()
    await form.getByLabel("Provider").selectOption("gw")
    await form.getByRole("button", { name: "Load models" }).click()
    await form.getByText("Loaded 2 models from gw").waitFor()

    // openai/gpt-4o has built-in $2.5 input, $10 output, $1.25 cacheRead (50%), and effective $3.125 cacheWrite (125%).
    // Remote pricing matches all effective built-in rates (and omits cacheRead), so picking it must NOT force a custom
    // override that drops built-in cacheRead ($1.25) to the 10% fallback ($0.25).
    await form.getByLabel("Choose a loaded model").selectOption("openai/gpt-4o")
    const inputVal = await form.getByLabel(/Input \$\/1M tokens/).inputValue()
    const cacheReadVal = await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()
    const cacheWriteVal = await form.getByLabel("Cache write $/1M tokens (optional)").inputValue()
    assert(
      inputVal === "" && cacheReadVal === "" && cacheWriteVal === "",
      `expected built-in gpt-4o pricing to be kept, but custom fields were filled: input=${JSON.stringify(inputVal)} cacheRead=${JSON.stringify(cacheReadVal)} cacheWrite=${JSON.stringify(cacheWriteVal)}`,
    )
  })
} finally {
  fakeProvider.close()
}
