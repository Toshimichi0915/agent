import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const LONG = `https://long.example/${"a".repeat(300)}`
const TEXT = [
  "1. Download the [installer](https://get.example/install.sh).",
  "2. Read the [guide][g].",
  "3. Open [![logo](https://img.example/logo.png)](https://image-link.example/home).",
  "4. Run [`setup`](https://code-link.example/setup).",
  "5. See <https://auto.example/x> and https://bare.example/y and www.plain.example.",
  "6. Same text: [https://same.example/z](https://same.example/z).",
  "7. Spoofed: [https://good.example](https://evil.example/login).",
  "8. Write to [the team](mailto:team@mail.example) or read [the notes](/docs/notes).",
  `9. Fetch [the archive](${LONG}).`,
  "10. Check the licence.[^1]",
  "",
  "[^1]: It is MIT.",
  "",
  "[g]: https://ref.example/guide",
].join("\n")
const SHOWN = [
  "(https://get.example/install.sh)",
  "(https://ref.example/guide)",
  "(https://image-link.example/home)",
  "(https://code-link.example/setup)",
  "(https://evil.example/login)",
  "(mailto:team@mail.example)",
  "(/docs/notes)",
  `(${LONG})`,
]
const ONCE = ["https://auto.example/x", "https://bare.example/y", "www.plain.example", "https://same.example/z"]

await run("ss-mdlinks", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const schedule = {
    name: "Nightly",
    prompt: "Fetch [the report](https://sched.example/report) every night.",
    mode: "plan",
    rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0",
    dtstart: "2026-12-04T02:00:00",
    tzid: "UTC",
    maxRuntimeMin: 20,
    fromMode: "plan",
    upcoming: [],
  }
  t.db((db) => {
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: me.id,
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Set up", userId: me.id, attachmentIds: [] }],
        ["plan", "assistant_msg", { text: "I read the [release notes](https://agent-said.example/notes).\n\n```\nnpm test\n```" }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: { kind: "plan_to_execution", payload: { callId: "p1", planMd: `## Actions\n${TEXT}`, credentialIds: [], mcpServerIds: [] } },
    })
    seedSession(db, {
      id: "s_done",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      approved_plan_md: `## Actions\n${TEXT}`,
      events: [["execution", "user_msg", { text: "Go", userId: me.id, attachmentIds: [] }]],
    })
    seedSession(db, {
      id: "s_sched",
      workspaceId: wid,
      userId: me.id,
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Schedule it", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "r1", name: "request_schedule", args: { name: "Nightly" } }],
      ],
      approval: { kind: "schedule_register", payload: { callId: "r1", credentialIds: [], mcpServerIds: [], schedule } },
    })
  })
  const check = (text, where) => {
    for (const part of SHOWN) assert(text.includes(part), `${where}: the destination ${part.slice(0, 60)} should be shown, got:\n${text}`)
    assert(text.includes("It is MIT.") && !text.includes("(#"), `${where}: footnote links should not show an in-page destination, got:\n${text}`)
    for (const url of ONCE) assert(text.split(url).length === 2, `${where}: ${url} should appear once, not doubled, got:\n${text}`)
  }

  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  const card = A.locator("[data-pending-approval]")
  await card.getByRole("button", { name: "Approve and start" }).waitFor()
  check(await card.getByRole("tabpanel").innerText(), "plan preview")
  assert(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "a long destination should wrap inside the plan card")
  assert(
    await card.getByRole("heading", { name: "Footnotes" }).evaluate((el) => el.classList.contains("sr-only")),
    "the footnotes heading should stay visually hidden",
  )
  assert(
    (await A.locator("#conversation").innerText()).includes("release notes (https://agent-said.example/notes)"),
    "an agent message should show where its link points",
  )
  await card.getByRole("link", { name: /installer/ }).click()
  await A.getByRole("alertdialog").getByText("https://get.example/install.sh").waitFor()
  await A.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click()

  const copy = (page) =>
    page
      .locator("#conversation")
      .getByRole("button", { name: "Copy code" })
      .evaluate((el) => getComputedStyle(el).opacity)
  assert((await copy(A)) === "0", `with a mouse the copy button should stay hidden until hover or focus, got opacity ${await copy(A)}`)
  const touch = await (
    await A.context()
      .browser()
      .newContext({ isMobile: true, hasTouch: true, viewport: { width: 380, height: 800 }, storageState: await A.context().storageState() })
  ).newPage()
  await touch.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  await touch.locator("#conversation").getByRole("button", { name: "Copy code" }).waitFor()
  assert((await copy(touch)) === "1", `on a touch screen the copy button should be visible, got opacity ${await copy(touch)}`)
  await touch.context().close()

  await A.goto(`${t.BASE}/w/${wid}/s/s_done`)
  await A.getByRole("button", { name: "Details" }).click()
  const sheet = A.getByRole("dialog")
  await sheet.getByText("Approved plan").waitFor()
  check(await sheet.innerText(), "approved plan in the details sheet")
  assert(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "a long destination should wrap inside the details sheet")
  const levels = await sheet.evaluate((el) => [...el.querySelectorAll("h2,h3,h4,h5,h6")].map((h) => `${h.tagName}:${h.textContent}`).join(" "))
  assert(levels.includes("H3:Approved plan H4:Actions"), `the approved plan's headings should follow its title without skipping a level, got ${levels}`)
  assert(
    await sheet.getByRole("region", { name: "Session details" }).evaluate((el) => el.tabIndex === 0 && getComputedStyle(el).overflowY === "auto"),
    "the details scroll area should be reachable with the keyboard",
  )

  await A.goto(`${t.BASE}/w/${wid}/s/s_sched`)
  const request = A.locator("[data-pending-approval]")
  await request.getByRole("button", { name: "Approve schedule" }).waitFor()
  assert(
    (await request.getByLabel("What each run is told to do").inputValue()).includes("(https://sched.example/report)"),
    "a schedule request shows its instructions as plain text, destination included",
  )
})
