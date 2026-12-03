import { run, assert, ADMIN_PW } from "./lib.mjs"
import { PNG } from "./seed.mjs"

await run("r25-paste", 8662, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "paste", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/new`)
  const composer = A.getByLabel("Message to hortus")
  await composer.waitFor()

  const table = "Region\tQ1\tQ2\nEMEA\t120\t135\nAPAC\t98\t110"
  const prevented = await composer.evaluate(
    (el, [text, png]) => {
      const data = new DataTransfer()
      data.setData("text/plain", text)
      data.setData("text/html", `<table><tr><td>${text.replaceAll("\t", "</td><td>").replaceAll("\n", "</td></tr><tr><td>")}</td></tr></table>`)
      data.items.add(new File([new Uint8Array(png)], "image.png", { type: "image/png" }))
      const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
      el.dispatchEvent(event)
      return event.defaultPrevented
    },
    [table, [...PNG]],
  )
  await A.waitForTimeout(1500)
  const chips = await A.getByRole("button", { name: /Remove attachment/ }).allTextContents()
  const uploads = (await t.api(A, "GET", "/api/snapshot")).body.uploads.map((u) => u.filename)

  assert(
    !prevented && uploads.length === 0,
    `pasting copied table cells (the clipboard holds the text, its HTML and a picture of it, as Excel, Word and Numbers put there) ${prevented ? "cancels the text paste" : "keeps the text"} and uploads ${uploads.join(", ") || "nothing"} as an attachment (${chips.length} attachment chip shown). Whenever the clipboard carries any file, the composer drops the text the person meant to paste and attaches a screenshot of it instead, which the agent then can't read as text.`,
  )
})
