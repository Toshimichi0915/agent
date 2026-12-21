import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "schchange",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const base = {
      name: "Nightly",
      prompt: "Write the nightly report.",
      mode: "plan",
      rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0",
      dtstart: "2026-12-04T02:00:00",
      tzid: "UTC",
      maxRuntimeMin: 20,
      credentialIds: [],
      mcpServerIds: [],
      enabled: true,
    }
    const check = { checkKind: "http", checkConfig: { url: "https://example.com/health" } }
    const ids = [
      (await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, base)).body.id,
      (await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, { ...base, ...check, name: "Health" })).body.id,
    ]
    const settingsOf = async (id) => {
      const live = (await t.api(A, "GET", "/api/snapshot")).body.schedules.find((s) => s.id === id)
      return Object.fromEntries(Object.entries(live).filter(([key]) => key in base || /^(check|trigger[A]|cooldown|retrigger|maxT)/.test(key)))
    }
    const ask = async (session, id, change) => {
      const before = await settingsOf(id)
      const schedule = { ...before, ...change, fromMode: "plan", upcoming: [], target: { id, revision: 1, before } }
      t.db((db) =>
        seedSession(db, {
          id: session,
          workspaceId: wid,
          userId: me.id,
          title: "Change the report",
          status: "awaiting_approval",
          events: [
            ["plan", "user_msg", { text: "Commit as hortus-bot", userId: me.id, attachmentIds: [] }],
            ["plan", "tool_call", { callId: "r1", name: "request_schedule_update", args: { schedule: before.name, reason: "as asked" } }],
          ],
          approval: {
            kind: "schedule_update",
            payload: { callId: "r1", reason: "The bot should sign the report.", schedule, review: { warnings: [], taintedOrigin: false } },
          },
        }),
      )
      await A.goto(`${t.BASE}/w/${wid}/s/${session}`)
      const card = A.locator("section", { has: A.getByRole("heading", { name: "Request to change a schedule" }) })
      await card.getByRole("button", { name: "Approve change" }).waitFor()
      return card
    }

    const prompt = "Write the nightly report as hortus-bot."
    const card = await ask("s_change", ids[0], { prompt, maxRuntimeMin: 45 })
    const text = await card.innerText()
    assert(/This changes the schedule Nightly\./.test(text), `the card should say which schedule it changes:\n${text}`)
    for (const part of [base.prompt, prompt, "20 minutes per run", "45 minutes per run", "The bot should sign the report.", "Next runs"])
      assert(text.includes(part), `the card should show “${part}”:\n${text}`)
    assert(!/^Repeats$/m.test(text), `the card should list only the settings that change:\n${text}`)

    const edit = card.getByRole("button", { name: "Edit settings before approving" })
    await edit.click()
    const form = A.getByRole("dialog", { name: "Edit the requested change" })
    assert((await form.getByLabel("What each run should do").inputValue()) === prompt, "the form should start from the requested settings")
    await form.getByLabel("Time limit per run (minutes)").fill("60")
    await form.getByRole("button", { name: "Use these settings" }).click()
    await form.waitFor({ state: "detached" })
    assert(await edit.evaluate((el) => el === document.activeElement), "focus should return to the button that opened the form")
    await card.getByText("60 minutes per run").first().waitFor()
    await card.getByText("The agent asked for: 45 minutes per run").waitFor()

    await card.getByRole("button", { name: "Approve change" }).click()
    await A.getByText("Approved. The change was made.", { exact: true }).waitFor()
    const saved = await settingsOf(ids[0])
    assert(
      saved.maxRuntimeMin === 60 && saved.prompt === prompt && saved.rrule === base.rrule && saved.dtstart === base.dtstart,
      `approving should change the schedule in place: ${JSON.stringify(saved)}`,
    )
    await card.getByText(/Approved with changes by admin/).waitFor()
    await card.getByRole("button", { name: /Request to change a schedule/ }).click()
    await card.getByText("The agent asked for: 45 minutes per run").waitFor()
    await card.getByText("20 minutes per run").first().waitFor()

    const steps = Array.from({ length: 40 }, (_, i) => `Step ${i + 1}: check service ${i + 1}.`)
    const long = [...steps.slice(0, 20), "Post the result to #public.", ...steps.slice(20)].join("\n")
    t.db((db) => db.prepare("UPDATE schedules SET prompt = ? WHERE id = ?").run(steps.join("\n"), ids[0]))
    const acting = await ask("s_long", ids[0], { prompt: long, mode: "execution" })
    const lines = acting.getByRole("group", { name: /Changed lines of/ })
    assert((await lines.locator("ins").innerText()).includes("Post the result to #public."), "the added line should stand out")
    assert((await lines.getByText("… 18 unchanged lines …").count()) === 2, `unchanged lines should be folded:\n${await lines.innerText()}`)
    await acting.getByText("Each run will act right away, and no person reviews it first.").waitFor()

    await t.api(A, "POST", "/api/approvals/a_s_long/decide", { decision: "reject" })
    await A.goto(`${t.BASE}/inbox/requests?request=a_s_long`)
    const past = A.getByRole("dialog")
    await past.getByText("This would have changed the schedule Nightly.").waitFor()
    const heard = await past.getByRole("group", { name: /Changed lines of/ }).innerText()
    assert(heard.includes("Asked to add:") && !/Added:|Removed:/.test(heard), `a rejected request added no line:\n${heard}`)

    const nothing = "These are the current settings, so approving changes nothing."
    await A.goto(t.BASE)
    const until = (time) => ({ rrule: `${base.rrule};UNTIL=20991231T${time}Z` })
    t.db((db) => db.prepare("UPDATE schedules SET rrule = ? WHERE id = ?").run(until("000000").rrule, ids[1]))
    const later = await ask("s_until", ids[1], until("180000"))
    await later
      .getByText(/UNTIL=20991231T180000Z/)
      .first()
      .waitFor()
    assert((await later.getByText(nothing).count()) === 0, "a repeat rule that ends later the same day is a change")

    const same = await ask("s_same", ids[1], { maxRuntimeMin: 45 })
    await same.getByRole("button", { name: "Edit settings before approving" }).click()
    await form.getByLabel("Time limit per run (minutes)").fill("20")
    await form.getByRole("button", { name: "Use these settings" }).click()
    await same.getByText(nothing).waitFor()
    await same.getByRole("button", { name: "Approve change" }).click()
    await A.getByText("Approved. These were already the settings, so nothing changed.", { exact: true }).waitFor()

    const signIn = async (name) => {
      const body = { scope: `user:${me.id}`, kind: "storage_state", name, description: "", confidentiality: "PRIVATE", acl: [{ kind: "user", id: me.id }] }
      const cookie = { name: "s", value: name, domain: "shop.example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }
      const state = { cookies: [cookie], origins: [] }
      const made = await t.api(A, "POST", "/api/credentials", { ...body, targetDomains: ["shop.example.com"], env: [], storageState: state })
      assert(made.status === 200, `adding the sign-in failed: ${JSON.stringify(made.body)}`)
      await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${made.body.id}`)
      return made.body.id
    }
    const [reader, editor, auditor] = [await signIn("shop-reader"), await signIn("shop-editor"), await signIn("shop-auditor")]
    const uses = { checkKind: "command", checkCommand: "node check.js", checkConfig: null, checkCredentialIds: [reader], mode: "execution" }
    const clash = "Only one of them will be used there."
    const apart = await ask("s_apart", ids[1], { ...uses, credentialIds: [editor] })
    await apart.getByText("Each run will also be able to use shop-editor.").waitFor()
    assert((await apart.getByText(clash).count()) === 0, "a sign-in for the check and one for the runs are never used together")
    const together = await ask("s_together", ids[1], { ...uses, credentialIds: [editor, auditor] })
    await together.getByText(clash).waitFor()

    t.db((db) => {
      seedSession(db, { id: "s_run", workspaceId: wid, status: "running", is_scheduled: 1, schedule_prompt: "Check it.", schedule_id: ids[1] })
      db.prepare("UPDATE schedules SET active_session_id = 's_run' WHERE id = ?").run(ids[1])
    })
    const notify = await ask("s_notify", ids[1], { mode: "script", prompt: "" })
    await notify.getByText(/A run this schedule started is still going\./).waitFor()
    await notify.getByRole("button", { name: "Approve change" }).click()
    const confirm = A.getByRole("alertdialog", { name: "Stop the run in progress?" })
    await confirm.getByRole("button", { name: "Cancel" }).click()
    await confirm.waitFor({ state: "detached" })
    assert((await A.getByText(/A run of this schedule is in progress/).count()) === 0, "Cancel should go back to the card without an error")
    await notify.getByRole("button", { name: "Approve change" }).click()
    await confirm.getByRole("button", { name: "Stop run and approve" }).click()
    await A.getByText("Approved. The change was made.", { exact: true }).waitFor()
    assert((await settingsOf(ids[1])).mode === "script", "approving should make the schedule notify only")
    const run = (await t.api(A, "GET", "/api/snapshot")).body.sessions.find((s) => s.id === "s_run")
    assert(run.status === "aborted", `the run in progress should be stopped, not ${run.status}`)
  },
  { model: true },
)
