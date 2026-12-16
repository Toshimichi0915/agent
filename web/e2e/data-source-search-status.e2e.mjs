import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "ds-search-ui",
  async (t) => {
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    await page.goto(`${t.BASE}/settings/admin/data-sources`)

    const section = page.getByRole("region", { name: "Search index" })
    await section.waitFor()
    const text = await section.innerText()
    assert(text.includes("Search index"), "should render the Search index card")
    assert(text.includes("Local semantic"), "should show local semantic mode")
    assert(text.includes("embeddinggemma-300m"), "should show active model name")

    const reindexBtn = section.getByRole("button", { name: "Reindex" })
    await reindexBtn.click()
    await page.getByRole("menuitem", { name: "Rebuild keyword index" }).click()
    await page.getByText("Search index rebuild queued").waitFor()

    await page.setViewportSize({ width: 380, height: 800 })
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    assert(!overflow, "data sources page with search index card should not overflow horizontally at 380 px")
  },
  { model: false, vm: false },
)
