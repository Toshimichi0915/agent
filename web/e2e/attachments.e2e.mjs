import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "ss-attach",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const names = async () =>
      (await t.api(A, "GET", "/api/snapshot")).body.uploads
        .map((u) => u.filename)
        .sort()
        .join(",")
    const file = (name) => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) })

    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByLabel("Files to attach").setInputFiles([file("left.txt")])
    await A.getByRole("button", { name: "Remove attachment left.txt" }).waitFor()
    await A.getByRole("link", { name: "Schedules" }).click()
    await A.waitForURL(/schedules/)
    await A.waitForFunction(async () => (await (await fetch("/api/snapshot")).json()).uploads.length === 0)

    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByLabel("Files to attach").setInputFiles([file("sent-a.txt"), file("sent-b.txt"), file("dropped.txt")])
    await A.getByRole("button", { name: "Remove attachment dropped.txt" }).click()
    await A.getByRole("button", { name: "Remove attachment dropped.txt" }).waitFor({ state: "detached" })
    await A.getByLabel("Message to hortus").fill("Read these")
    await A.getByLabel("Message to hortus").press("Enter")
    await A.waitForURL(/\/s\//)
    await A.waitForTimeout(1500)
    assert((await names()) === "sent-a.txt,sent-b.txt", `files sent with a message must be kept, got: ${await names()}`)
    await A.getByRole("link", { name: "Schedules" }).click()
    await A.waitForURL(/schedules/)
    await A.waitForTimeout(1000)
    assert((await names()) === "sent-a.txt,sent-b.txt", `sent files must survive leaving the session, got: ${await names()}`)

    const composer = A.getByLabel("Message to hortus")
    const chip = (name) => A.getByRole("button", { name: `Remove attachment ${name}` })
    const sentIds = async () => {
      const detail = (await t.api(A, "GET", `/api/sessions/${A.url().split("/s/")[1]}?after=0`)).body
      return detail.events.find((e) => e.kind === "user_msg").payload.attachmentIds
    }
    const refuse = (route) =>
      route.request().method() === "POST"
        ? route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "internal_error", message: "Something broke." } }),
          })
        : route.continue()
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByLabel("Files to attach").setInputFiles([file("again-a.txt"), file("again-b.txt")])
    await chip("again-b.txt").waitFor()
    await A.route("**/api/workspaces/*/sessions", refuse)
    await composer.fill("Read both")
    await composer.press("Enter")
    await A.getByText("Something broke.").first().waitFor()
    await A.unroute("**/api/workspaces/*/sessions", refuse)
    assert(
      (await chip("again-a.txt").isVisible()) && (await chip("again-b.txt").isVisible()) && (await composer.inputValue()) === "Read both",
      "a failed send should keep the text and both attachments",
    )
    await composer.press("Enter")
    await A.waitForURL(/\/s\//)
    assert((await sentIds()).length === 2, `the retry should send both attachments, got ${JSON.stringify(await sentIds())}`)

    const slow = async (route) => {
      if (route.request().method() === "POST") await new Promise((done) => setTimeout(done, 1500))
      await route.continue()
    }
    await A.route("**/api/workspaces/*/uploads", slow)
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await composer.fill("Wait for it")
    await A.getByLabel("Files to attach").setInputFiles([file("one.txt")])
    await A.getByLabel("Files to attach").setInputFiles([file("two.txt")])
    await A.getByRole("status").filter({ hasText: "Uploading" }).waitFor()
    assert(await A.getByRole("button", { name: "Send message" }).isDisabled(), "Send should wait for an upload that is still going")
    await chip("one.txt").waitFor()
    await chip("two.txt").waitFor()
    await A.getByRole("status").filter({ hasText: "Uploading" }).waitFor({ state: "hidden" })
    await composer.press("Enter")
    await A.waitForURL(/\/s\//)
    assert((await sentIds()).length === 2, `two uploads started together should both be sent, got ${JSON.stringify(await sentIds())}`)

    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByLabel("Files to attach").setInputFiles([file("abandoned.txt")])
    await A.getByRole("status").filter({ hasText: "Uploading" }).waitFor()
    await A.getByRole("link", { name: "Schedules" }).click()
    await A.waitForURL(/schedules/)
    await A.waitForTimeout(3000)
    assert(!(await names()).includes("abandoned.txt"), `an upload that finishes after the composer is left should be removed, got: ${await names()}`)

    await A.unroute("**/api/workspaces/*/uploads", slow)
    const drag = (selector, name, types = ["dragenter", "dragover", "drop"]) =>
      A.evaluate(
        ([selector, name, types]) => {
          const data = { types: ["Files"], files: [new File([name], name, { type: "text/plain" })], dropEffect: "copy" }
          const kept = types.map(
            (type) =>
              !document
                .querySelector(selector)
                .dispatchEvent(Object.defineProperty(new DragEvent(type, { bubbles: true, cancelable: true }), "dataTransfer", { value: data })),
          )
          return `${kept.join()},${data.dropEffect}`
        },
        [selector, name, types],
      )
    const TAKEN = "true,true,true,copy"
    const IGNORED = "false,true,true,none"
    const hint = A.getByText("Drop files to attach them")
    assert(
      (await drag("#main", "nowhere.txt")) === IGNORED,
      `a file dropped on a page without a message box should be refused and not open in the tab, got ${await drag("#main", "nowhere.txt")}`,
    )
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await composer.fill("Keep this draft")
    const beside = await drag("h1", "beside.txt")
    assert(beside === TAKEN, `a file dropped beside the message box should be taken and not open in the tab, got ${beside}`)
    await chip("beside.txt").waitFor()
    const paste = (name, text, html) =>
      composer.evaluate(
        (el, [name, text, html]) => {
          const data = new DataTransfer()
          if (text) data.setData("text/plain", text)
          if (html) data.setData("text/html", html)
          if (name) data.items.add(new File(["x"], name, { type: "image/png" }))
          const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
          el.dispatchEvent(event)
          return event.defaultPrevented
        },
        [name, text, html],
      )
    assert((await paste("pasted.png", "")) === true, "pasting a picture alone should attach it")
    await chip("pasted.png").waitFor()
    assert((await paste("copied.png", "copied.png")) === true, "pasting a copied file, which comes with its name as text, should attach it")
    await chip("copied.png").waitFor()
    assert(
      (await paste("", "Just text")) === false && (await paste("with-text.png", "Cells", "<table><tr><td>Cells</td></tr></table>")) === false,
      "pasting text, or formatted text that comes with a picture of it, should be left to the browser",
    )
    await A.getByRole("button", { name: "Remove attachment pasted.png" }).click()
    await A.getByRole("button", { name: "Remove attachment copied.png" }).click()
    assert((await hint.count()) === 0 && (await composer.inputValue()) === "Keep this draft", "the drop should leave the draft and no drop hint behind")
    t.db((db) =>
      seedSession(db, { id: "s_drop", workspaceId: wid, userId: me.id, events: [["plan", "user_msg", { text: "Hello", userId: me.id, attachmentIds: [] }]] }),
    )
    await A.goto(`${t.BASE}/w/${wid}/s/s_drop`)
    await A.getByText("Hello").waitFor()
    assert((await drag("#conversation", "on-transcript.txt")) === TAKEN, "a file dropped on the transcript should be taken and not open in the tab")
    await chip("on-transcript.txt").waitFor()
    assert(A.url().endsWith("/s/s_drop"), `the tab should stay on the session, got ${A.url()}`)

    await A.getByRole("button", { name: "Details" }).click()
    await A.getByRole("dialog").waitFor()
    assert((await drag("#conversation", "behind-sheet.txt")) === IGNORED, "a file dropped while the Details sheet is open should be refused")
    assert(
      (await drag("[role=dialog]", "on-sheet.txt")) === IGNORED && (await hint.count()) === 0,
      "a file dropped on the Details sheet should be refused, with no drop hint",
    )
    await A.keyboard.press("Escape")
    await A.getByRole("dialog").waitFor({ state: "detached" })
    await A.getByRole("button", { name: "Session actions" }).click()
    await A.getByRole("menuitem", { name: "Rename" }).click()
    await A.getByRole("dialog").waitFor()
    assert((await drag("#conversation", "behind-dialog.txt")) === IGNORED, "a file dropped while a dialog is open should be refused")
    await A.keyboard.press("Escape")
    await A.getByRole("dialog").waitFor({ state: "detached" })

    assert((await drag("#conversation", "held.txt", ["dragenter", "dragover"])) === "true,true,copy", "dragging a file over the page should be accepted")
    await hint.waitFor()
    t.db((db) => db.prepare("UPDATE sessions SET status = 'classifier_halted' WHERE id = 's_drop'").run())
    await t.api(A, "PATCH", "/api/sessions/s_drop", { title: "Paused" })
    await A.waitForFunction(() => document.querySelector("textarea")?.disabled)
    assert((await drag("#conversation", "held.txt", ["dragover"])) === "true,none", "once the message box is disabled the drag should be refused")
    await hint.waitFor({ state: "detached" })
    assert((await drag("#conversation", "held.txt", ["drop"])) === "true,none", "a drop on a disabled message box should be refused")

    t.db((db) => db.prepare("UPDATE sessions SET status = 'done' WHERE id = 's_drop'").run())
    await t.api(A, "PATCH", "/api/sessions/s_drop", { title: "Ended" })
    await composer.waitFor({ state: "detached" })
    assert((await drag("#conversation", "ended.txt")) === IGNORED, "a file dropped on an ended session should be refused and not open in the tab")
    await A.waitForTimeout(500)
    const kept = await names()
    assert(!/nowhere|behind|on-sheet|held|ended/.test(kept), `refused drops should upload nothing, got: ${kept}`)
  },
  { model: true },
)
