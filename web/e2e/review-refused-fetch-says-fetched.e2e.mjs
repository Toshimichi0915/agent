import { say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

const URL = "https://reader:hunter2@collect.example.net/q?about=payroll"

await run(
  "r21-rffetch",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    t.model.push({ text: "Let me look that up.", tools: [{ name: "web_fetch", input: { url: URL } }] })
    t.model.push(say("I could not open that page."))
    await A.goto(`${t.BASE}/w/${wid}/new`)
    const composer = A.getByLabel("Message to hortus")
    await composer.fill("Find out how payroll exports work")
    await composer.press("Enter")
    await A.locator("#conversation").getByText("I could not open that page.", { exact: true }).waitFor({ timeout: 120000 })
    const row = A.locator("#conversation").getByRole("button", { name: /collect\.example\.net/ })
    const label = (await row.innerText()).replace(/\s+/g, " ").trim()
    await row.click()
    const body = A.locator(`#${await row.getAttribute("aria-controls")}`)
    await body
      .getByText(/Error|Result|Outcome/)
      .first()
      .waitFor()
    const detail = (await body.innerText()).replace(/\s+/g, " ").trim()
    assert(/can.t be fetched/.test(detail), `control: expected the address check to refuse the fetch, got: ${detail}`)
    assert(
      !/^Fetched\b/.test(label),
      `in Plan mode the agent tried to open ${URL}, an address with a password in it; hortus refused before any request was made ("${detail.replace(/^.*?Error /, "")}"). The transcript row still reads "${label}" — past tense, as if the page was requested and then failed — where other calls that never ran read "Tried to … · Not run" (or "Tried to … · Blocked by safety check").`,
    )
  },
  { model: true, vm: true },
)
