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
            { id: "google/gemini-2.5-pro" },
          ],
        }),
      )
    if (slowDelayMs > 0) setTimeout(send, slowDelayMs)
    else send()
    return
  }
  res.writeHead(404).end("{}")
})

const fakeAnthropic = createServer((req, res) => {
  if (req.url?.startsWith("/v1/models")) {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }] }))
    return
  }
  res.writeHead(404).end("{}")
})

const fakeCatalog = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      openai: {
        name: "OpenAI",
        models: {
          "gpt-5.4": { id: "gpt-5.4", cost: { input: 99, output: 99 }, limit: { context: 100000 } },
        },
      },
      google: {
        name: "Google",
        models: {
          "gemini-2.5-pro": { id: "gemini-2.5-pro", cost: { input: 1.25, output: 10, cache_read: 0.125 }, limit: { context: 1000000 } },
        },
      },
      anthropic: {
        name: "Anthropic",
        models: {
          "claude-opus-5-5": { id: "claude-opus-5-5", cost: { input: 4, output: 20, cache_read: 0.4, cache_write: 5 }, limit: { context: 200000 } },
        },
      },
    }),
  )
})

await Promise.all([
  new Promise((resolve) => fakeProvider.listen(0, "127.0.0.1", resolve)),
  new Promise((resolve) => fakeAnthropic.listen(0, "127.0.0.1", resolve)),
  new Promise((resolve) => fakeCatalog.listen(0, "127.0.0.1", resolve)),
])
const fakeUrl = `http://127.0.0.1:${fakeProvider.address().port}`
const fakeAntUrl = `http://127.0.0.1:${fakeAnthropic.address().port}`
const fakeCatalogUrl = `http://127.0.0.1:${fakeCatalog.address().port}`

try {
  await run(
    "providers-models",
    async (t) => {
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
      await A.getByText("Models need setup").waitFor()
      await A.getByText("No model providers configured").waitFor()
      await A.getByText("Not configured").first().waitFor()

      // Add OpenAI Responses provider with custom baseUrl (API format starts unselected)
      await A.getByRole("button", { name: "Add provider" }).click()
      assert((await form.getByLabel("API format").inputValue()) === "", "API format must start unselected")
      assert(await form.getByRole("button", { name: "Add provider", exact: true }).isDisabled(), "Add provider must stay disabled until API format is chosen")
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
      await form.getByLabel("API format").selectOption("openai_chat")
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

      // Configure Agent model: models auto-load for the selected provider, provider prices override catalog, catalog enriches missing prices
      await A.getByRole("button", { name: "Edit Agent model" }).click()
      const modelInput = form.getByLabel("Model ID")
      assert(!!(await modelInput.getAttribute("aria-describedby")), "Model ID input must have aria-describedby pointing to its hint")
      await form.getByText("Loaded 4 models from openrouter").waitFor()

      // Picking openai/gpt-5.4 honors provider's price ($2.5 / $10) over models.dev ($99 / $99), with dynamic fallback placeholders
      await form.getByLabel("Choose a loaded model").selectOption("openai/gpt-5.4")
      assert((await form.getByLabel("Input $/1M tokens", { exact: true }).inputValue()) === "2.5", "provider price must override catalog price")
      assert((await form.getByLabel("Output $/1M tokens", { exact: true }).inputValue()) === "10", "provider price must override catalog price")
      assert((await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "", "absent remote cache read must stay empty")
      await form.getByText(/Auto-filled from openrouter/).waitFor()
      assert(
        (await form.getByLabel("Cache read $/1M tokens (optional)").getAttribute("placeholder")) === "0.25",
        "cache read placeholder should reflect 10% of input price",
      )
      assert(
        (await form.getByLabel("Cache write $/1M tokens (optional)").getAttribute("placeholder")) === "3.125",
        "cache write placeholder should reflect 125% of input price",
      )

      // Picking google/gemini-2.5-pro auto-fills pricing and context window from models.dev catalog; editing allows manual override and reset
      await form.getByLabel("Choose a loaded model").selectOption("google/gemini-2.5-pro")
      assert((await form.getByLabel("Input $/1M tokens", { exact: true }).inputValue()) === "1.25", "catalog input price must auto-fill")
      assert((await form.getByLabel("Output $/1M tokens", { exact: true }).inputValue()) === "10", "catalog output price must auto-fill")
      assert((await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "0.125", "catalog cache read price must auto-fill")
      assert((await form.getByLabel("Context window (optional)").inputValue()) === "1000000", "catalog context window must auto-fill")
      await form.getByText(/Auto-filled from models\.dev/).waitFor()
      await form.getByLabel("Input $/1M tokens", { exact: true }).fill("2.0")
      await form.getByRole("button", { name: "Reset to loaded price" }).click()
      assert((await form.getByLabel("Input $/1M tokens", { exact: true }).inputValue()) === "1.25", "Reset to loaded price must restore catalog input price")

      // Picking anthropic/claude-sonnet-4 applies remote provider cache prices
      await form.getByLabel("Choose a loaded model").selectOption("anthropic/claude-sonnet-4")
      assert((await form.getByLabel("Input $/1M tokens", { exact: true }).inputValue()) === "3", "remote input must fill")
      assert((await form.getByLabel("Output $/1M tokens", { exact: true }).inputValue()) === "15", "remote output must fill")
      assert((await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "0.6", "remote cache read price must be applied")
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
      await A.getByText("cache: $0.05 read / $0.625 write").waitFor()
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

      // Point anthropic at the local mock endpoint for the slow provider-switch race test
      await t.api(A, "PUT", "/api/admin/providers/anthropic", { api: "anthropic", apiKey: "sk-ant-e2e", baseUrl: fakeAntUrl })

      // Race test: open dialog (auto-loading slow openrouter), immediately switch provider to anthropic
      slowDelayMs = 400
      await A.getByRole("button", { name: "Edit Agent model" }).click()
      await form.getByLabel("Provider").selectOption("anthropic")
      await form.getByText("Loaded 1 model from anthropic").waitFor()
      await new Promise((r) => setTimeout(r, 550))
      assert(
        (await form.getByText("Loaded 1 model from anthropic").count()) === 1,
        "stale slow load response must not overwrite models for the newly selected provider",
      )
      slowDelayMs = 0

      // Picking claude-opus-5-5 from anthropic auto-fills catalog prices and context window
      await form.getByLabel("Choose a loaded model").selectOption("claude-opus-5-5")
      assert((await form.getByLabel("Input $/1M tokens", { exact: true }).inputValue()) === "4", "catalog input price should fill for Anthropic model")
      assert((await form.getByLabel("Output $/1M tokens", { exact: true }).inputValue()) === "20", "catalog output price should fill for Anthropic model")
      assert((await form.getByLabel("Cache read $/1M tokens (optional)").inputValue()) === "0.4", "catalog cache read should fill for Anthropic model")
      assert((await form.getByLabel("Cache write $/1M tokens (optional)").inputValue()) === "5", "catalog cache write should fill for Anthropic model")
      assert((await form.getByLabel("Context window (optional)").inputValue()) === "200000", "catalog context window should fill for Anthropic model")

      await form.getByRole("button", { name: "Save model", exact: true }).click()
      await toast("Agent model updated")
      await form.waitFor({ state: "hidden" })
      const agentAfter = (await snapshot()).modelPresets[0].models.agent
      assert(
        agentAfter.provider === "anthropic" &&
          agentAfter.model === "claude-opus-5-5" &&
          agentAfter.usdPerMtok?.input === 4 &&
          agentAfter.contextTokens === 200000,
        `Agent model not saved with catalog values: ${JSON.stringify(agentAfter)}`,
      )

      // Configure remaining roles and verify "Models need setup" banner disappears
      for (const role of ["classifier_stage1", "classifier_stage2", "pi_detector"]) {
        await t.api(A, "PUT", `/api/admin/model-presets/default/models/${role}`, {
          provider: "anthropic",
          model: "claude-opus-5-5",
          usdPerMtok: { input: 4, output: 20 },
        })
      }
      await A.getByText("Models need setup").waitFor({ state: "detached" })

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
    },
    { catalogUrl: fakeCatalogUrl },
  )
} finally {
  fakeProvider.close()
  fakeAnthropic.close()
  fakeCatalog.close()
}
