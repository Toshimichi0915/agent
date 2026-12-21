import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("palette", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const ok = async (method, path, body) => {
    const r = await t.api(A, method, path, body)
    assert(r.status < 300, `${method} ${path} answered ${r.status}: ${JSON.stringify(r.body)}`)
    return r.body
  }
  const { id: alpha } = await ok("POST", "/api/workspaces", { name: "alpha", ownerKind: "user", ownerId: me.id })
  const { id: beta } = await ok("POST", "/api/workspaces", { name: "beta", ownerKind: "user", ownerId: me.id })
  const { id: source, token } = await ok("POST", "/api/data-sources", { kind: "push", name: "handbook", confidentiality: "PUBLIC", integrity: "CLEAN" })
  for (const wid of [alpha, beta]) await ok("PUT", `/api/workspaces/${wid}/resources/data_source/${source}`)
  const push = async (doc) => {
    const r = await fetch(`${t.BASE}/api/data-sources/${source}/documents`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(doc),
    })
    assert(r.ok, `pushing ${doc.doc_id} answered ${r.status}: ${await r.text()}`)
  }
  const lines = Array.from({ length: 1200 }, (_, i) => (i === 699 ? "To undo a release, run the zebrafish rollback." : `Step ${i + 1} of the guide`))
  const guide = {
    doc_id: "guides/release.md",
    title: "Release guide",
    author: "Mika",
    ts: "2026-12-01T09:00:00Z",
    body: lines.join("\n"),
    metadata: { source_url: "https://example.com/release" },
    attachments: [{ filename: "checklist.txt", mime_type: "text/plain", content_base64: Buffer.from("tick these").toString("base64") }],
  }
  await push(guide)
  for (let i = 10; i < 35; i++)
    await push({ doc_id: `notes/${i}`, title: `Walrus note ${i}`, body: `Walrus ${i}`, ts: new Date(Date.UTC(2026, 0, i)).toISOString() })
  t.db((db) => {
    seedSession(db, { id: "s_fix", workspaceId: alpha, userId: me.id, title: "Fix the zebrafish importer" })
    seedSession(db, { id: "s_other", workspaceId: beta, userId: me.id, title: "Plan the beta launch" })
  })

  const searches = []
  A.on("request", (r) => new URL(r.url()).pathname === "/api/search" && searches.push(new URL(r.url()).searchParams))
  const palette = A.getByRole("dialog", { name: "Search" })
  const input = palette.getByRole("combobox")
  const option = (name) => palette.getByRole("option", { name })
  const drawer = A.getByRole("dialog", { name: /Release guide/ })
  const selected = async () => {
    const row = palette.locator('[role=option][aria-selected="true"]')
    assert((await input.getAttribute("aria-activedescendant")) === (await row.getAttribute("id")), "the search box should announce the highlighted result")
    return (await row.innerText()).replace(/\s+/g, " ")
  }
  const asked = async (act, what) => {
    const before = searches.length
    await act()
    const deadline = Date.now() + 5000
    while (searches.length === before && Date.now() < deadline) await A.waitForTimeout(20)
    assert(searches.length === before + 1, `${what} should search once, searched ${searches.length - before} times`)
    return searches.at(-1)
  }

  await A.goto(`${t.BASE}/w/${alpha}`)
  await A.getByRole("link", { name: /Fix the zebrafish importer/ })
    .first()
    .waitFor()
  await A.keyboard.press("Control+k")
  await option(/Fix the zebrafish importer/).waitFor()
  assert((await option(/Plan the beta launch/).count()) === 0, "the empty palette should list the current workspace's sessions only")
  await input.pressSequentially("z")
  await palette.getByText("Type at least 2 characters to search session history and data sources").waitFor()
  await A.waitForTimeout(400)
  assert(searches.length === 0, "an empty or one-letter query should not reach the server")

  const first = await asked(() => input.pressSequentially("ebrafish"), "typing a word")
  assert(first.get("q") === "zebrafish" && first.get("types") === "all" && first.get("current_workspace_id") === alpha, `unexpected search ${first}`)
  await option(/Release guide/).waitFor()
  assert(/Fix the zebrafish importer/.test(await selected()), `the first result should be highlighted, got ${await selected()}`)
  assert(
    /handbook/.test(await option(/Release guide/).innerText()) && /L\d+/.test(await option(/Release guide/).innerText()),
    "a document should show its source and lines",
  )
  assert(
    (await option(/Release guide/)
      .locator("mark", { hasText: "zebrafish" })
      .count()) > 0,
    "the searched word should be highlighted",
  )

  await A.keyboard.press("ArrowDown")
  await A.keyboard.press("Enter")
  await drawer.waitFor()
  await palette.waitFor({ state: "detached" })
  const region = drawer.getByRole("region", { name: "Document contents" })
  const matched = region.locator("[data-matched]", { hasText: "zebrafish rollback" })
  await matched.waitFor()
  assert(
    await matched.evaluate((el) => el.getBoundingClientRect().top < innerHeight && el.offsetTop >= el.offsetParent.scrollTop),
    "the matched line should be in view",
  )

  const numbers = () => region.locator("[aria-hidden].tabular-nums").allInnerTexts()
  const contiguous = async (what) => {
    const shown = (await numbers()).map(Number)
    assert(shown.length && shown.every((n, i) => n === shown[0] + i), `${what}: the lines should follow one another`)
    return shown
  }
  const start = (await contiguous("first page"))[0]
  const earlier = region.getByRole("button", { name: /Load earlier lines/ })
  const topLine = region.getByText(`Step ${start} of the guide`, { exact: true })
  await region.evaluate((el) => (el.scrollTop = 0))
  const before = (await topLine.boundingBox()).y
  await earlier.click()
  await drawer.getByText(/^Loaded lines/).waitFor()
  const after = (await topLine.boundingBox()).y
  assert(Math.abs(after - before) < 2, `loading earlier lines should keep the reader's place, moved ${after - before} px`)
  while (await earlier.count()) {
    const count = (await numbers()).length
    await earlier.click()
    await A.waitForFunction((n) => document.querySelectorAll("[aria-label='Document contents'] [aria-hidden].tabular-nums").length > n, count)
  }
  assert((await contiguous("after loading earlier lines"))[0] === 1, "loading earlier lines should reach line 1")
  assert(await region.evaluate((el) => el === document.activeElement), "when there is nothing earlier left, focus should move to the document")
  const later = region.getByRole("button", { name: /Load more lines/ })
  while (await later.count()) {
    const count = (await numbers()).length
    await later.click()
    await A.waitForFunction((n) => document.querySelectorAll("[aria-label='Document contents'] [aria-hidden].tabular-nums").length > n, count)
  }
  assert((await contiguous("after loading more lines")).at(-1) === 1200, "loading more lines should reach the end")

  const [download] = await Promise.all([A.waitForEvent("download"), drawer.getByRole("link", { name: "Download checklist.txt" }).click()])
  const chunks = []
  for await (const chunk of await download.createReadStream()) chunks.push(chunk)
  assert(
    download.suggestedFilename() === "checklist.txt" && Buffer.concat(chunks).toString() === "tick these",
    "the attachment should download as it was pushed",
  )

  await push({ ...guide, attachments: [{ ...guide.attachments[0], content_base64: Buffer.from("tick these too").toString("base64") }] })
  await A.waitForFunction((old) => document.querySelector("a[aria-label='Download checklist.txt']")?.href !== old, download.url())
  const [again] = await Promise.all([A.waitForEvent("download"), drawer.getByRole("link", { name: "Download checklist.txt" }).click()])
  assert((await again.failure()) === null, "an attachment pushed again while the preview is open should still download")

  await drawer.getByRole("button", { name: "Open source" }).click()
  const leaving = A.getByRole("alertdialog")
  await leaving.getByText("This link came from an indexed data source.").waitFor()
  await leaving.getByText("https://example.com/release").waitFor()
  await leaving.locator(":focus").waitFor()
  await A.waitForTimeout(100)
  await A.keyboard.press("Escape")
  await leaving.waitFor({ state: "detached" })
  assert(await drawer.isVisible(), "cancelling the link should leave the preview open")

  const count = searches.length
  for (const [how, leave] of [
    ["Escape", () => A.keyboard.press("Escape")],
    ["Ctrl+K", () => A.keyboard.press("Control+k")],
    ["Back to search", () => drawer.getByRole("button", { name: /Back to search/ }).click()],
  ]) {
    await leave()
    await palette.waitFor()
    await drawer.waitFor({ state: "detached" })
    await A.waitForTimeout(100)
    assert((await input.inputValue()) === "zebrafish", `${how} should keep the search text`)
    assert(/Release guide/.test(await selected()), `${how} should keep the document highlighted, got ${await selected()}`)
    assert(await input.evaluate((el) => el === document.activeElement), `${how} should put focus back in the search box`)
    await A.keyboard.press("Enter")
    await drawer.waitFor()
  }
  assert(searches.length === count, "going back to the results should not search again")
  await drawer.getByRole("button", { name: "Close preview" }).click()
  await drawer.waitFor({ state: "detached" })
  assert((await palette.count()) === 0, "closing the preview should close the search too")
  await A.keyboard.press("Control+k")
  await palette.waitFor()
  assert((await input.inputValue()) === "", "the next search should start empty")

  await asked(() => input.fill("walrus"), "typing another word")
  await option("Show more data sources").waitFor()
  const more = await asked(() => option("Show more data sources").click(), "Show more")
  assert(more.get("types") === "data_sources", "Show more should switch to data sources")
  await palette.getByText("Showing top 20 results — refine your query").waitFor()
  assert(await input.evaluate((el) => el === document.activeElement), "Show more should keep focus in the search box")
  assert((await palette.getByRole("button", { name: "Data sources" }).getAttribute("aria-pressed")) === "true", "Data sources should be the pressed filter")
  const inside = await asked(() => palette.getByRole("button", { name: "In alpha" }).click(), "narrowing to the workspace")
  assert(inside.get("scope") === "workspace" && inside.get("workspace_id") === alpha, `unexpected search ${inside}`)

  await palette.getByRole("button", { name: "All", exact: true }).click()
  await input.fill("")
  await option(/New session/).waitFor()
  await input.fill("sched")
  await palette.getByText("Jump to").waitFor()
  assert(/Schedules/.test(await selected()), "a matching page should be pinned on top")
  await input.fill('"sched"')
  await palette.getByText("Navigation & Settings").waitFor()
  assert((await palette.getByText("Jump to").count()) === 0, "a query with operators should not pin pages")
  await input.fill("-walrus")
  await palette.getByText("Add a search term next to the -excluded one to see results.").waitFor()

  await input.fill("")
  await A.waitForTimeout(400)
  const quiet = searches.length
  const ime = await A.context().newCDPSession(A)
  await ime.send("Input.imeSetComposition", { text: "せいうち", selectionStart: 4, selectionEnd: 4 })
  await A.waitForTimeout(500)
  assert(searches.length === quiet, "an unfinished composition should not search")
  await asked(() => ime.send("Input.insertText", { text: "海象" }), "finishing the composition")
  await palette.getByText("No matching results", { exact: true }).first().waitFor()
  await A.keyboard.press("Escape")
  await palette.waitFor({ state: "detached" })

  await A.getByRole("link", { name: "New session" }).first().click()
  const composer = A.locator("#main textarea")
  const focusedComposer = A.locator("#main textarea:focus")
  await composer.fill("Focus on the risky parts.")
  await A.getByRole("button", { name: /Plan first/ }).click()
  await A.getByRole("menuitemradio", { name: /Start working/ }).click()
  await A.keyboard.press("Control+k")
  await input.fill("zebrafish rollback")
  await option(/Release guide/).click()
  await drawer.getByRole("button", { name: "Start Plan session" }).click()
  await drawer.waitFor({ state: "detached" })
  const draft = await composer.inputValue()
  assert(draft.includes(`handbook (data_source_id: ${source}, doc_id: guides/release.md, line`), `the draft should point at the document, got ${draft}`)
  assert(draft.endsWith("Focus on the risky parts."), "what was already written should stay")
  await A.getByRole("button", { name: /Plan first/ }).waitFor()
  await focusedComposer.waitFor()

  await A.keyboard.press("Control+k")
  await input.fill("zebrafish rollback")
  await option(/Release guide/).click()
  await A.evaluate(() => {
    navigator.clipboard.writeText = () => new Promise((resolve) => (window.finishCopy = resolve))
  })
  await drawer.getByRole("button", { name: "Copy reference" }).click()
  await drawer.getByRole("button", { name: "Choose a workspace for the Plan session" }).click()
  await A.getByRole("menu").waitFor()
  await A.evaluate(() => window.finishCopy())
  await A.getByText("Reference copied").first().waitFor()
  await A.keyboard.press("Escape")
  await A.waitForTimeout(200)
  assert(await A.locator("[data-slot=sheet-content]").isVisible(), "Escape should leave the preview open while a menu in it is open")
  if (await A.getByRole("menu").count()) await A.keyboard.press("Escape")
  await A.getByRole("menu").waitFor({ state: "detached" })
  assert(await drawer.isVisible(), "closing the menu should leave the preview open")
  await drawer.getByRole("button", { name: "Choose a workspace for the Plan session" }).click()
  await A.getByRole("menuitem", { name: "beta" }).click()
  await A.waitForURL(new RegExp(`/w/${beta}/new$`))
  assert((await composer.inputValue()).includes("guides/release.md"), "the other workspace should get its own draft")
  await focusedComposer.waitFor()
  assert((await t.api(A, "GET", "/api/snapshot")).body.sessions.length === 2, "Start Plan session should not send anything by itself")

  await A.keyboard.press("Control+k")
  await input.fill("zebrafish rollback")
  await option(/Release guide/).click()
  await drawer.waitFor()
  await ok("PUT", "/api/admin/paused", { paused: true })
  await drawer.locator("button:disabled", { hasText: "Start Plan session" }).waitFor()
  await ok("PUT", "/api/admin/paused", { paused: false })
  await drawer.locator("button:enabled", { hasText: "Start Plan session" }).waitFor()
  await ok("DELETE", `/api/data-sources/${source}`)
  await A.getByRole("dialog").getByText("Document unavailable").waitFor()
  await A.getByRole("dialog").getByRole("button", { name: "Close preview" }).click()

  const bob = await t.addUser(A, "bob")
  const { id: bobs } = await (async () => {
    const B = await t.page("dark", { width: 380, height: 800 })
    await t.login(B, "bob", "user password one")
    const made = await t.api(B, "POST", "/api/workspaces", { name: "bobs-long-workspace-name-for-a-phone", ownerKind: "user", ownerId: bob })
    await B.goto(`${t.BASE}/w/${made.body.id}`)
    await B.getByRole("heading").first().waitFor()
    await B.keyboard.press("Control+k")
    await B.getByRole("dialog").getByRole("combobox").fill("walrus")
    await B.getByText("No matching results", { exact: true }).first().waitFor()
    const wide = await B.getByRole("dialog").evaluate(
      (el) => [...el.querySelectorAll("*")].filter((x) => x.getBoundingClientRect().right > innerWidth + 1).length,
    )
    assert(wide === 0, "the palette should fit a 380 px screen")
    return made.body
  })()
  await A.goto(`${t.BASE}/settings/workspace/${bobs}/general`)
  await A.getByRole("heading", { name: "General" }).waitFor()
  await A.keyboard.press("Control+k")
  await option(/Open inbox/).waitFor()
  assert((await palette.getByRole("group", { name: "Where to search" }).count()) === 0, "a System Admin who isn't a member should not get a workspace scope")
  assert((await option(/New session/).count()) === 0, "a System Admin who isn't a member should not get member-only actions")
})
