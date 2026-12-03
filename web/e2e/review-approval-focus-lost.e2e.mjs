import { run, assert, ADMIN_PW } from "./lib.mjs"
import { plan, say } from "./fake-model.mjs"

await run(
  "r6-appr-focus",
  7704,
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const composer = A.getByLabel("Message to hortus")
    await A.goto(`${t.BASE}/w/${wid}/new`)
    t.model.push(say("What should it print?"))
    await composer.fill("Print a greeting")
    await composer.press("Enter")
    await A.waitForURL(/\/s\//)
    await A.locator(".md").getByText("What should it print?").waitFor({ timeout: 90000 })
    assert(await composer.evaluate((el) => el === document.activeElement), "setup: the composer should have focus after the reply")

    t.model.push({ ...plan("1. Run `echo hi`."), delayMs: 500 })
    await composer.fill("Print hi")
    await composer.press("Enter")
    await A.getByRole("heading", { name: "Review plan" }).waitFor({ timeout: 90000 })
    await A.waitForTimeout(300)
    const focused = await A.evaluate(() => {
      const el = document.activeElement
      if (!el || el === document.body) return "the page itself (document.body)"
      return el.closest("[data-pending-approval]") ? null : `${el.tagName.toLowerCase()} “${el.getAttribute("aria-label") ?? el.textContent?.slice(0, 40)}”`
    })
    assert(
      focused === null,
      `a keyboard user replies in the composer and waits; when the agent's plan arrives the composer is disabled and keyboard focus falls to ${focused}. Tabbing then starts over at the top of the page (“Skip to content”, the sidebar) instead of reaching the plan that now needs a decision (the same happens for every approval request and safety-check pause)`,
    )
  },
  { model: true, vm: true },
)
