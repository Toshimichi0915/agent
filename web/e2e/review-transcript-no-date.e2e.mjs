import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("r11-date", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const then = new Date(Date.now() - 3 * 86_400_000)
  t.db((db) => {
    seedSession(db, {
      id: "s_old",
      workspaceId: wid,
      userId: me.id,
      minutesAgo: 3 * 1440,
      events: [
        ["plan", "user_msg", { text: "Old question", userId: me.id, attachmentIds: [] }],
        ["plan", "assistant_msg", { text: "Old answer" }],
      ],
    })
    db.prepare("INSERT INTO session_events (session_id, seq, mode, kind, payload, created) VALUES (?, ?, ?, ?, ?, ?)").run(
      "s_old",
      3,
      "plan",
      "user_msg",
      JSON.stringify({ text: "New question", userId: me.id, attachmentIds: [] }),
      new Date().toISOString(),
    )
  })
  await A.goto(`${t.BASE}/w/${wid}/s/s_old`)
  const main = A.locator("#conversation")
  await main.getByText("New question").waitFor()
  const dates = await A.evaluate((iso) => {
    const d = new Date(iso)
    return [
      d.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
      d.toLocaleDateString(undefined, { weekday: "long" }),
      d.toLocaleDateString(undefined, { weekday: "short" }),
      d.toLocaleDateString(),
    ]
  }, then.toISOString())
  const shown = await main.evaluate((el) => `${el.innerText}\n${[...el.querySelectorAll("[title]")].map((x) => x.getAttribute("title")).join("\n")}`)
  const labels = await main.getByText(/said at/).evaluateAll((els) => els.map((el) => el.parentElement.innerText.trim()))
  assert(
    dates.some((d) => shown.includes(d)),
    `a message from three days ago and one from today are both stamped with a clock time only (${labels.join(" / ")}), with no date anywhere in the transcript, so a session picked up again later reads as if everything happened today`,
  )
})
