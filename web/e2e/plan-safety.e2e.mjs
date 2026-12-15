import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("plan-safety", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "plan-safety", ownerKind: "user", ownerId: me.id })).body.id
  const asked = ["plan", "user_msg", { text: "Research the options", userId: me.id, attachmentIds: [] }]
  t.db((db) => {
    seedSession(db, {
      id: "s_chat",
      workspaceId: wid,
      title: "From chat",
      events: [["plan", "trigger_msg", { text: "Summarise https://example.com/", integrity: "TAINTED", confidentiality: "PUBLIC" }]],
    })
    seedSession(db, {
      id: "s_private",
      workspaceId: wid,
      userId: me.id,
      title: "Read private data",
      events: [asked],
      accesses: [{ source_kind: "data_source", source_ref: "d1", confidentiality: "PRIVATE", integrity: "CLEAN" }],
    })
    seedSession(db, { id: "s_free", workspaceId: wid, userId: me.id, title: "Nothing to protect", events: [asked] })
    seedSession(db, {
      id: "s_back",
      workspaceId: wid,
      userId: me.id,
      title: "Back from Execution",
      events: [asked],
      accesses: [{ source_kind: "rollback", source_ref: "privileged", confidentiality: "PRIVATE", integrity: "CLEAN" }],
    })
  })

  const header = A.locator("#main")
  const details = async () => {
    await A.getByRole("button", { name: "Details" }).click()
    const text = (await A.getByRole("region", { name: "Session details" }).innerText()).replace(/\s+/g, " ")
    await A.keyboard.press("Escape")
    await A.getByRole("dialog").waitFor({ state: "detached" })
    return text
  }

  await A.goto(`${t.BASE}/w/${wid}/s/s_chat`)
  await header.getByText("Web restricted").waitFor()
  assert((await header.getByText("Safety checks on").count()) === 0, "a session limited to given addresses should not also claim that safety checks are on")
  assert(/Until a person replies here, the agent can't search the web/.test(await details()), "the details should explain what is restricted and until when")

  await A.goto(`${t.BASE}/w/${wid}/s/s_private`)
  await header.getByText("Safety checks on").waitFor()
  assert((await header.getByText("Web restricted").count()) === 0, "a session a person has written in is not web restricted")
  const why = await details()
  assert(
    /On, because the agent has read private data\. A second AI model checks the agent's web searches and page visits/.test(why),
    `the details should say why the checks are on, got: ${why}`,
  )

  await A.goto(`${t.BASE}/w/${wid}/s/s_back`)
  await header.getByText("Used access earlier").waitFor()
  assert((await header.getByText("Private data read").count()) === 0, "going back to Plan after Execution with access should not claim private data was read")
  const back = await details()
  assert(/On, because earlier Execution work in this session had credentials/.test(back), `the details should name the earlier Execution work, got: ${back}`)
  assert(!/Earlier Execution work with credentials/.test(back), "the earlier Execution work should not be listed as content the agent read")

  await A.goto(`${t.BASE}/w/${wid}/s/s_free`)
  await A.getByText("Nothing to protect").first().waitFor()
  assert((await header.getByText(/Safety checks on|Web restricted/).count()) === 0, "a session with nothing to protect shows no safety badge")
  assert(/Off\. Web searches and page visits aren't checked/.test(await details()), "the details should say the checks are off and why")
  assert((await t.api(A, "PATCH", `/api/workspaces/${wid}`, { alwaysEnableSafetyChecks: true })).status === 200, "could not turn on safety checks")
  await header.locator("p[role=status][aria-live=polite]").getByText("Safety checks are now on.").waitFor()
  assert((await t.api(A, "PATCH", `/api/workspaces/${wid}`, { alwaysEnableSafetyChecks: false })).status === 200, "could not turn safety checks off again")
  await header.locator("p[role=status][aria-live=polite]").getByText("Safety checks are now off.").waitFor()

  await A.goto(`${t.BASE}/settings/workspace/${wid}/safety`)
  await A.getByText("On when needed").waitFor()
  await A.getByLabel("Always check every session").click()
  await A.getByText("Always on", { exact: true }).waitFor()
  await A.getByText("Safety checks are switched on for the whole workspace, because the workspace is set to always check.").waitFor()

  await A.goto(`${t.BASE}/w/${wid}/s/s_free`)
  await header.getByText("Safety checks on").waitFor()
  assert(
    /On, because the workspace is set to always check/.test(await details()),
    "turning on 'always check' should turn the checks on for an existing Plan session",
  )
})
