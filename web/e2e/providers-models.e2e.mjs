import { createServer } from "node:http"

import { ADMIN_PW, assert, run } from "./lib.mjs"

let slowDelayMs = 0
const fakeProvider = createServer((req, res) => {
  if (req.url === "/models") {
    if (req.headers.authorization !== "Bearer sk-e2e-openrouter") {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "bad key" } }))
      return
    }
    const send = () =>
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: [
            { id: "openai/gpt-5.4", context_length: 400000, pricing: { prompt: "0.0000025", completion: "0.00001" } },
            {
              id: "anthropic/claude-sonnet-4",
              context_length: 200000,
              pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000006", input_cache_write: "0.00000375" },
            },
            {
              id: "custom/demo-model",
              context_length: 64000,
              pricing: { prompt: "0.0000005", completion: "0.000002", input_cache_read: "0.00000005", input_cache_write: "0.000000625" },
            },
          ],
        }),
      )
    if (slowDelayMs > 0) setTimeout(send, slowDelayMs)
    else send()
    return
  }
  res.writeHead(404).end("{}")
})

await new Promise((resolve) => fakeProvider.listen(0, "127.0.0.1", resolve))
const fakeUrl = `http://127.0.0.1:${fakeProvider.address().port}`

try {
  await run("providers-models", async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const snapshot = async () => (await t.api(A, "GET", "/api/snapshot")).body
    const form = A.getByRole("dialog").first()
    const toast = (text) => A.locator("li[data-swipe-direction]", { hasText: text }).first().waitFor()
    const rowMenu = async (name, item) => {
      await A.getByRole("button", { name: `Actions for ${name}` }).click()
      await A.getByRole("menuitem", { name: item }).click()
    }
    const confirm = async (title, button) => {
      const d = A.getByRole("alertdialog")
      await d.getByText(title).waitFor()
      await d.getByRole("button", { name: button, exact: true }).click()
      await d.waitFor({ state: "hidden" })
    }

    await A.goto(`${t.BASE}/settings/admin/providers`)
    await A.getByRole("heading", { name: "AI & models", exact: true, level: 1 }).waitFor()
    await A.getByText("Model provider API key missing").waitFor()
    await A.getByText("No model providers configured").waitFor()

    // Add OpenAI Responses provider with custom baseUrl
    await A.getByRole("button", { name: "Add provider" }).click()
    await form.getByLabel("API format").selectOption("openai_responses")
    await form.getByLabel("Name", { exact: true }).fill("openrouter")
    await form.getByLabel("API key").fill("sk-e2e-openrouter")
    await form.getByLabel("Base URL (optional)").fill(fakeUrl)
    await form.getByRole("button", { name: "Add provider", exact: true }).click()
    await toast("Provider “openrouter” added")
    await form.waitFor({ state: "hidden" })
    assert(!(await A.content()).includes("sk-e2e-openrouter"), "provider API key must never appear in the page")
    await A.getByText(fakeUrl).waitFor()

    // Trying to add a duplicate provider name shows an inline error and disables submit
    await A.getByRole("button", { name: "Add provider" }).click()
    await form.getByLabel("Name", { exact: true }).fill("openrouter")
    await form.getByLabel("API key").fill("sk-dup")
    await form.getByRole("alert").filter({ hasText: "already exists" }).waitFor()
    assert(await form.getByRole("button", { name: "Add provider", exact: true }).isDisabled(), "duplicate add must be disabled")
    await form.getByRole("button", { name: "Cancel", exact: true }).click()
    await form.waitFor({ state: "hidden" })

    // Edit provider: keep key when switching openai_responses -> openai_chat on same baseUrl
    await rowMenu("openrouter", "Edit")
    assert((await form.getByLabel("API key").inputValue()) === "", "stored API key must not be sent back to the edit form")
    await form.getByLabel("API format").selectOption("openai_chat")
    await form.getByRole("button", { name: "Save changes", exact: true }).click()
    await toast("Provider “openrouter” updated")
    await form.waitFor({ state: "hidden" })
    assert((await snapshot()).admin.providers.find((p) => p.name === "openrouter").api === "openai_chat", "API format was not updated")

    // Changing baseUrl without re-entering API key is blocked in UI
    await rowMenu("openrouter", "Edit")
    await form.getByLabel("Base URL (optional)").fill(`${fakeUrl}/v2`)
    await form.getByText("The endpoint now points at a different server").waitFor()
    assert(
      await form.getByRole("button", { name: "Save changes", exact: true }).isDisabled(),
      "save must be disabled when base URL changes without re-entering API key",
    )
    await form.getByRole("button", { name: "Cancel", exact: true }).click()
    await form.waitFor({ state: "hidden" })

    // Configure Agent model using Load models + verify ARIA wiring & price validation
    await A.getByRole("button", { name: "Edit Agent model" }).click()
    const modelInput = form.getByLabel("Model ID")
    assert(!!(await modelInput.getAttribute("aria-describedby")), "Model ID input must have aria-describedby pointing to its hint")

    await form.getByLabel("Provider").selectOption("openrouter")
    await form.getByRole("button", { name: "Load models" }).click()
    await form.getByText("Loaded 3 models from openrouter").waitFor()

    // Picking openai/gpt-5.4 honors OpenRouter's differing price ($2.5 / $10) instead of discarding it, with dynamic fallback placeholders
    await form.getByLabel("Choose a loaded model").selectOption("openai/gpt-5.4")
    assert((await form.getByLabel("Input $/1M tokens", { exact: true }).inputValue()) === "2.5", "differing remote provider price must be applied")
    assert((await form.getByLabel("Output $/1M tokens", { exact: true }).inputValue()) === "10", "differing remote provider price must be applied")
    assert((await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "", "absent remote cache read must stay empty")
    assert(
      (await form.getByLabel("Cache read $/1M tokens (optional)").getAttribute("placeholder")) === "0.25",
      "cache read placeholder should reflect 10% of custom input price",
    )
    assert(
      (await form.getByLabel("Cache write $/1M tokens (optional)").getAttribute("placeholder")) === "3.125",
      "cache write placeholder should reflect 125% of custom input price",
    )

    // Picking anthropic/claude-sonnet-4 honors differing remote cache read price ($0.6 vs built-in $0.3)
    await form.getByLabel("Choose a loaded model").selectOption("anthropic/claude-sonnet-4")
    assert((await form.getByLabel("Input $/1M tokens", { exact: true }).inputValue()) === "3", "matching input must still fill when remote cache read differs")
    assert(
      (await form.getByLabel("Output $/1M tokens", { exact: true }).inputValue()) === "15",
      "matching output must still fill when remote cache read differs",
    )
    assert((await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "0.6", "differing remote cache read price must be applied")
    assert((await form.getByLabel("Cache write $/1M tokens (optional)").inputValue()) === "3.75", "remote cache write price must be applied")

    await form.getByLabel("Choose a loaded model").selectOption("custom/demo-model")
    assert((await modelInput.inputValue()) === "custom/demo-model", "picking a loaded model should fill Model ID")
    assert((await form.getByLabel("Input $/1M tokens").inputValue()) === "0.5", "picking a loaded model with pricing should auto-fill input price")
    assert((await form.getByLabel("Output $/1M tokens").inputValue()) === "2", "picking a loaded model with pricing should auto-fill output price")
    assert(
      (await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "0.05",
      "picking a loaded model with cache read pricing should auto-fill cache read price",
    )
    assert(
      (await form.getByLabel("Cache write $/1M tokens (optional)").inputValue()) === "0.625",
      "picking a loaded model with cache write pricing should auto-fill cache write price",
    )
    assert(
      (await form.getByLabel("Context window (optional)").inputValue()) === "64000",
      "picking a loaded model with context_length should auto-fill context window",
    )

    // Clearing only output price triggers field-level aria-invalid on output price input
    await form.getByLabel("Output $/1M tokens").fill("")
    await form.getByRole("button", { name: "Save model", exact: true }).click()
    assert((await form.getByLabel("Output $/1M tokens").getAttribute("aria-invalid")) === "true", "output price input must be marked aria-invalid")
    await form.getByLabel("Output $/1M tokens").fill("2")

    await form.getByRole("button", { name: "Save model", exact: true }).click()
    await toast("Agent model updated")
    await form.waitFor({ state: "hidden" })
    await A.getByText("openrouter / custom/demo-model", { exact: true }).waitFor()
    await A.getByText("cache: $0.05 read / $0.625 write, custom").waitFor()
    const savedAgent = (await snapshot()).modelPresets[0].models.agent
    assert(
      savedAgent.model === "custom/demo-model" && savedAgent.usdPerMtok?.cacheRead === 0.05 && savedAgent.usdPerMtok?.cacheWrite === 0.625,
      `Agent cache prices were not saved: ${JSON.stringify(savedAgent)}`,
    )

    // Re-open Agent model: cache prices pre-fill, 0 is kept, and cleared cache write is removed
    await A.getByRole("button", { name: "Edit Agent model" }).click()
    assert((await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "0.05", "saved cache read price must pre-fill")
    assert((await form.getByLabel("Cache write $/1M tokens (optional)").inputValue()) === "0.625", "saved cache write price must pre-fill")
    await form.getByLabel("Cache read $/1M tokens (optional)").fill("0")
    await form.getByLabel("Cache write $/1M tokens (optional)").fill("")
    await form.getByRole("button", { name: "Save model", exact: true }).click()
    await toast("Agent model updated")
    await form.waitFor({ state: "hidden" })
    const editedAgent = (await snapshot()).modelPresets[0].models.agent
    assert(
      editedAgent.usdPerMtok?.cacheRead === 0 && editedAgent.usdPerMtok?.cacheWrite === undefined,
      `edited cache prices were not persisted cleanly: ${JSON.stringify(editedAgent)}`,
    )

    // Deleting a provider still used by Agent is blocked
    await rowMenu("openrouter", "Delete")
    const blockers = A.getByRole("dialog", { name: "“openrouter” can't be deleted yet" })
    await blockers.getByText("Agent").waitFor()
    await blockers.getByRole("button", { name: "Close" }).click()
    await blockers.waitFor({ state: "hidden" })

    // Add anthropic; switching anthropic -> openai_responses with default baseUrl requires key re-entry
    await A.getByRole("button", { name: "Add provider" }).click()
    await form.getByLabel("API format").selectOption("anthropic")
    await form.getByLabel("Name", { exact: true }).fill("anthropic")
    await form.getByLabel("API key").fill("sk-ant-e2e")
    await form.getByRole("button", { name: "Add provider", exact: true }).click()
    await toast("Provider “anthropic” added")
    await form.waitFor({ state: "hidden" })

    await rowMenu("anthropic", "Edit")
    await form.getByLabel("API format").selectOption("openai_responses")
    await form.getByText("The endpoint now points at a different server").waitFor()
    assert(await form.getByRole("button", { name: "Save changes", exact: true }).isDisabled(), "switching default endpoint must require key re-entry")
    await form.getByRole("button", { name: "Cancel", exact: true }).click()
    await form.waitFor({ state: "hidden" })

    // Race test: start slow Load models on openrouter, immediately switch provider to anthropic
    slowDelayMs = 400
    await A.getByRole("button", { name: "Edit Agent model" }).click()
    await form.getByRole("button", { name: "Load models" }).click()
    await form.getByLabel("Provider").selectOption("anthropic")
    assert(!(await form.getByRole("button", { name: "Load models" }).isDisabled()), "Load models must re-enable immediately after switching providers")
    await new Promise((r) => setTimeout(r, 550))
    assert(
      (await form.getByText(/Loaded \d+ models from anthropic/).count()) === 0,
      "stale load response must not populate models under the newly selected provider",
    )
    slowDelayMs = 0

    // Picking a Common model clears stale custom prices & context window automatically
    await form.getByLabel("Common models").selectOption("claude-opus-5-5")
    assert((await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "", "common model should clear stale cache read price")
    assert((await form.getByLabel("Cache write $/1M tokens (optional)").inputValue()) === "", "common model should clear stale cache write price")

    // Entering only a cache price on a built-in model switches Input/Output to required and shows inline errors; "Use built-in prices" resets all fields
    await form.getByLabel("Cache read $/1M tokens (optional)").fill("0.2")
    await form.getByRole("button", { name: "Save model", exact: true }).click()
    assert((await form.getByLabel("Input $/1M tokens", { exact: true }).getAttribute("aria-invalid")) === "true", "input price must be marked invalid")
    assert((await form.getByLabel("Output $/1M tokens", { exact: true }).getAttribute("aria-invalid")) === "true", "output price must be marked invalid")
    await form.getByRole("button", { name: "Use built-in prices" }).click()
    assert((await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "", "Use built-in prices must clear cache read")
    assert((await form.getByLabel("Input $/1M tokens (optional)").getAttribute("aria-invalid")) === null, "Use built-in prices must clear price errors")

    await form.getByRole("button", { name: "Save model", exact: true }).click()
    await toast("Agent model updated")
    await form.waitFor({ state: "hidden" })
    const agentAfter = (await snapshot()).modelPresets[0].models.agent
    assert(agentAfter.usdPerMtok === null && agentAfter.contextTokens === null, `stale price or context carried over: ${JSON.stringify(agentAfter)}`)
    assert((await A.getByText("Model provider API key missing").count()) === 0, "missing-key banner should disappear once all roles have keys")

    await rowMenu("openrouter", "Delete")
    await confirm("Delete provider “openrouter”?", "Delete provider")
    await toast("Provider “openrouter” deleted")
    assert(!(await snapshot()).admin.providers.some((p) => p.name === "openrouter"), "provider was not deleted")

    // Web search services: add with a key, with page reading, with a required base URL; remove one (focus stays in the page)
    const addService = async (service) => {
      await A.getByRole("button", { name: "Add service" }).click()
      await form.getByLabel("Service").selectOption(service)
    }
    await addService("brave")
    await form.getByLabel("API key").fill("BSA-e2e-key")
    await form.getByRole("button", { name: "Add service", exact: true }).click()
    await toast("Brave Search added")
    await form.waitFor({ state: "hidden" })
    assert(!(await A.content()).includes("BSA-e2e-key"), "Brave Search key must not appear in page")

    await addService("exa")
    await form.getByLabel("API key").fill("exa-e2e-key")
    await form.getByRole("checkbox", { name: /Also read pages/ }).check()
    await form.getByRole("button", { name: "Add service", exact: true }).click()
    await toast("Exa added")
    await form.waitFor({ state: "hidden" })
    assert((await snapshot()).admin.providers.find((p) => p.name === "search:exa")?.readPages === true, "Exa should be stored as reading pages")
    await A.getByText("Reads pages", { exact: true }).waitFor()

    await addService("searxng")
    const addButton = form.getByRole("button", {
      name: "Add service",
      exact: true,
    })
    assert(await addButton.isDisabled(), "SearXNG can't be added without a base URL")
    await form.getByLabel("Base URL").fill("https://searx.e2e.example")
    await addButton.click()
    await toast("SearXNG added")
    await form.waitFor({ state: "hidden" })

    await addService("cloudflare")
    await form.getByLabel("API key").fill("cf-e2e-token")
    assert(await addButton.isDisabled(), "Cloudflare Web Search can't be added without its account ID")
    await form.getByLabel("Account ID").fill("acct-e2e")
    await form.getByLabel("Search backend").selectOption("exa")
    await addButton.click()
    await toast("Cloudflare Web Search added")
    await form.waitFor({ state: "hidden" })
    assert(
      JSON.stringify((await snapshot()).admin.providers.find((p) => p.name === "search:cloudflare")?.options) ===
        JSON.stringify({ account: "acct-e2e", backend: "exa" }),
      "Cloudflare's settings should be stored",
    )
    await A.getByText("acct-e2e", { exact: true }).waitFor()

    await addService("duckduckgo")
    assert((await form.getByLabel("API key").count()) === 0, "DuckDuckGo should not ask for an API key")
    await addButton.click()
    await toast("DuckDuckGo (no key) added")
    await form.waitFor({ state: "hidden" })
    const names = (await snapshot()).admin.providers.filter((p) => p.kind === "search").map((p) => p.name)
    assert(
      JSON.stringify(names.sort()) === JSON.stringify(["search:brave", "search:cloudflare", "search:duckduckgo", "search:exa", "search:searxng"]),
      `unexpected search services: ${names}`,
    )

    await rowMenu("Exa", "Remove")
    await confirm("Remove Exa?", "Remove service")
    await toast("Exa removed")
    const activeTag = await A.evaluate(() => document.activeElement?.tagName)
    assert(activeTag !== "BODY", "focus after removing a search service should stay in the page")

    // 64-character provider name must not overflow at 380 px in dark theme
    await t.api(A, "POST", "/api/admin/providers", { name: "a".repeat(64), api: "openai_chat", apiKey: "sk-long" })
    const mobile = await t.page("dark", { width: 380, height: 800 })
    await t.login(mobile, "admin", ADMIN_PW)
    await mobile.goto(`${t.BASE}/settings/admin/providers`)
    await mobile.getByRole("heading", { name: "AI & models", exact: true, level: 1 }).waitFor()
    const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    assert(!overflow, "AI & models page overflows horizontally at 380px with a 64-char provider name")
  })
} finally {
  fakeProvider.close()
}
