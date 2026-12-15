import { createServer } from "node:http"

import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("integrations", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const bob = await t.addUser(A, "bob")
  const snapshot = async () => (await t.api(A, "GET", "/api/snapshot")).body
  const admin = (await snapshot()).me.id
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "garden", ownerKind: "user", ownerId: admin })).body.id

  const form = A.getByRole("dialog").first()
  const popover = A.getByRole("dialog").last()
  const formError = (text) => form.getByRole("alert").filter({ hasText: text }).waitFor()
  const toast = (text) => A.locator("li[data-swipe-direction]", { hasText: text }).first().waitFor()
  const open = async (path, heading) => {
    await A.goto(t.BASE + path)
    await A.getByRole("heading", { name: heading, exact: true, level: 1 }).waitFor()
  }
  const rowMenu = async (name, item) => {
    await A.getByRole("button", { name: `Actions for ${name}` }).click()
    await A.getByRole("menuitem", { name: item }).click()
  }
  const confirm = async (title, button) => {
    const d = A.getByRole("alertdialog")
    await d.getByText(title).waitFor()
    await d.getByRole("button", { name: button, exact: true }).click()
    await d.waitFor({ state: "hidden" })
  }
  const submit = async (button, success) => {
    await form.getByRole("button", { name: button, exact: true }).click()
    await toast(success)
    await form.waitFor({ state: "hidden" })
  }
  const pickPrincipal = async (name) => {
    await form.getByRole("button", { name: "Add people or groups" }).click()
    await popover.locator("label", { hasText: name }).click()
    await A.keyboard.press("Escape")
  }
  const revealed = async (title) => {
    const d = A.getByRole("dialog", { name: title, exact: true })
    const token = await d.locator("code").first().innerText()
    await d.getByText("This is shown only once").waitFor()
    await d.getByRole("button", { name: "Done" }).click()
    await d.waitFor({ state: "hidden" })
    assert(!(await A.content()).includes(token), `${title}: the token is still in the page after closing the dialog`)
    return token
  }

  await open("/settings/admin/integrations", "Integrations")
  await A.getByText("Nothing connected").waitFor()
  await A.getByRole("button", { name: "Connect" }).click()
  await form.getByLabel("Name", { exact: true }).fill("Acme Slack")
  await form.getByLabel("Bot token", { exact: true }).fill("xoxb-first")
  await form.getByRole("button", { name: "Connect" }).click()
  await formError("Enter the signing secret.")
  await form.getByLabel("Signing secret", { exact: true }).fill("signing-first")
  await submit("Connect", "Slack connected")

  await rowMenu("Acme Slack", "Edit")
  assert((await form.getByLabel("Bot token", { exact: true }).inputValue()) === "", "a stored secret must not be sent back to the form")
  await form.getByText("Leave empty to keep it").first().waitFor()
  await form.getByLabel("Name", { exact: true }).fill("Acme chat")
  await form.getByLabel("Team ID (optional)").fill("T0123ABCD")
  await submit("Save changes", "Integration updated")
  const kept = (await snapshot()).integrations[0]
  assert(
    kept.name === "Acme chat" && kept.config.team_id === "T0123ABCD" && kept.config.bot_token === null && kept.config.signing_secret === null,
    `secrets were not kept on edit: ${JSON.stringify(kept)}`,
  )

  await rowMenu("Acme chat", "Edit")
  await form.getByLabel("API base URL (optional)").fill("https://slack.internal.example")
  await form.getByRole("button", { name: "Save changes" }).click()
  await formError("Re-enter the bot token: the API base now points at a different server.")
  await form.getByLabel("Bot token", { exact: true }).fill("xoxb-second")
  await form.getByLabel("Signing secret", { exact: true }).fill("signing-second")
  await submit("Save changes", "Integration updated")
  await A.getByText("https://slack.internal.example").waitFor()

  await open("/settings/admin/data-sources", "Data sources")
  await A.getByRole("button", { name: "New data source" }).click()
  await form.getByLabel("Name", { exact: true }).fill("handbook")
  await form.getByRole("button", { name: "Create data source" }).click()
  await formError("Choose who can read this data source.")
  await pickPrincipal("admin")
  await form.getByRole("button", { name: "Create data source" }).click()
  const token = await revealed("Push token")
  const handbook = (await snapshot()).dataSources.find((d) => d.name === "handbook")
  const push = (bearer, docId) =>
    fetch(`${t.BASE}/api/data-sources/${handbook.id}/documents`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ doc_id: docId, body: "Water the tomatoes." }),
    }).then((r) => r.status)
  assert((await push(token, "one")) === 200, "the revealed push token was not accepted")
  const row = A.getByRole("listitem").filter({ hasText: "handbook" })
  await row.getByText("1 document").waitFor()
  await row.getByText(`POST ${t.BASE}/api/data-sources/${handbook.id}/documents`).waitFor()
  await A.reload()
  await row.getByText("The token was shown once and can't be shown again.").waitFor()
  assert(!(await A.content()).includes(token), "the push token came back after a reload")

  await rowMenu("handbook", "Rotate token")
  await confirm("Rotate the push token for “handbook”?", "Rotate token")
  const rotated = await revealed("New push token")
  assert(rotated !== token, "rotating returned the same token")
  assert((await push(token, "two")) === 401, "the old push token still works after rotation")
  assert((await push(rotated, "two")) === 200, "the rotated push token was not accepted")

  await A.getByRole("button", { name: "New data source" }).click()
  await form.getByLabel("Name", { exact: true }).fill("eng-history")
  await form.getByLabel("Source", { exact: true }).selectOption("slack")
  await form.getByLabel("Slack channel ID").fill("C0123ABCD")
  await form.getByLabel("Public").click()
  await submit("Create data source", "Data source created")
  const history = (await snapshot()).dataSources.find((d) => d.name === "eng-history")
  assert(history.sourceConfig === '{"channels":["C0123ABCD"]}', `a channel typed but not added was dropped: ${history.sourceConfig}`)
  await rowMenu("eng-history", "Sync now")
  await A.getByRole("listitem").filter({ hasText: "eng-history" }).getByText("Last sync failed:").waitFor()

  await t.api(A, "POST", "/api/data-sources", {
    kind: "push",
    name: "bob-notes",
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    acl: [{ kind: "user", id: bob }],
  })
  await open(`/settings/workspace/${wid}/resources`, "Data & access")
  const pinned = A.getByRole("switch", { name: "Use Past sessions on this workspace" })
  assert((await pinned.isChecked()) && (await pinned.isDisabled()), "the workspace's own session logs must be shown as always on")
  const blocked = A.getByRole("listitem").filter({ hasText: "bob-notes" })
  await blocked.getByText("Can't be enabled: not every workspace member is on its access list.").waitFor()
  assert(await blocked.getByRole("switch").isDisabled(), "an ineligible data source must not be switchable")
  await A.getByRole("switch", { name: "Use handbook on this workspace" }).click()
  await toast("handbook turned on")
  assert((await snapshot()).workspaces.find((w) => w.id === wid).enabledDataSourceIds.includes(handbook.id), "the data source was not enabled on the workspace")

  await open("/settings/admin/triggers", "Chat triggers")
  await A.getByRole("button", { name: "New chat trigger" }).click()
  await form.getByLabel("Name", { exact: true }).fill("eng-chat")
  await form.getByLabel("Slack channel ID").fill("general")
  await form.getByLabel("Public").click()
  await form.getByLabel("Starts sessions in").selectOption(wid)
  await form.getByRole("button", { name: "Add chat trigger" }).click()
  await formError("channel ID")
  await form.getByLabel("Slack channel ID").fill("C0123ABCD")
  await submit("Add chat trigger", "Chat trigger added")
  const trigger = A.getByRole("listitem").filter({ hasText: "eng-chat" })
  await trigger.getByText("when hortus is @mentioned · starts sessions in garden").waitFor()

  await rowMenu("eng-chat", "Edit")
  await form.getByLabel("Start a session").selectOption("all")
  await form.getByLabel("Private").click()
  await pickPrincipal("bob")
  await form.getByRole("button", { name: "Save changes" }).click()
  await formError("garden")
  await form.getByLabel("Public").click()
  await submit("Save changes", "Chat trigger updated")
  await trigger.getByText("on every message · starts sessions in garden").waitFor()
  const saved = (await snapshot()).triggerChannels[0]
  assert(
    saved.triggerMode === "all" && saved.confidentiality === "PUBLIC" && saved.workspaceId === wid,
    `the trigger edit was not saved: ${JSON.stringify(saved)}`,
  )

  await open("/settings/admin/integrations", "Integrations")
  await A.getByText("Used by data source “eng-history”, chat trigger “eng-chat”").waitFor()
  await rowMenu("Acme chat", "Disconnect")
  await confirm("Disconnect “Acme chat”?", "Disconnect")
  const blockers = A.getByRole("dialog", { name: "“Acme chat” can't be disconnected yet" })
  await blockers.getByText('data source "eng-history"').waitFor()
  await blockers.getByText('chat trigger "eng-chat"').waitFor()
  await blockers.getByRole("button", { name: "Close" }).click()
  await open("/settings/admin/triggers", "Chat triggers")
  await rowMenu("eng-chat", "Delete")
  await confirm("Delete chat trigger “eng-chat”?", "Delete chat trigger")
  await toast("Chat trigger deleted")
  await open("/settings/admin/data-sources", "Data sources")
  await rowMenu("eng-history", "Delete")
  await confirm("Delete data source “eng-history”?", "Delete data source")
  await toast("Data source deleted")
  await open("/settings/admin/integrations", "Integrations")
  await rowMenu("Acme chat", "Disconnect")
  await confirm("Disconnect “Acme chat”?", "Disconnect")
  await toast("Slack disconnected")
  await A.getByText("Nothing connected").waitFor()

  const received = []
  const receiver = createServer((req, res) => {
    received.push(req.url)
    res.end("ok")
  })
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve))
  try {
    const host = `127.0.0.1:${receiver.address().port}`
    await open("/settings/notifications", "Notifications")
    await A.getByRole("button", { name: "Add channel" }).click()
    assert((await form.getByRole("button", { name: "All events" }).getAttribute("aria-pressed")) === "true", "a new webhook must start with all events")
    await form.getByLabel("Type").selectOption("webhook")
    await form.getByLabel("Label (optional)").fill("pager")
    await form.getByLabel("Webhook URL").fill(`http://${host}/hook?key=s3cret`)
    await submit("Add channel", "Channel added")
    const channel = A.getByRole("listitem").filter({ hasText: "pager" })
    await channel.getByText(`All events · sends to ${host}`).waitFor()
    assert(!(await A.content()).includes("s3cret"), "the webhook URL must not come back to the page")

    await A.getByRole("button", { name: "Send test to pager" }).click()
    await channel.getByRole("status").filter({ hasText: "Test failed:" }).waitFor()
    assert(received.length === 0, `the daemon reached a loopback webhook: ${received.join(", ")}`)

    await rowMenu("pager", "Edit")
    assert((await form.getByLabel("Webhook URL").inputValue()) === "", "the stored webhook URL must not be sent back to the form")
    await form.getByRole("button", { name: "Actionable events" }).click()
    assert(!(await form.getByLabel("Turn completed").isChecked()), "the actionable preset must leave out completed turns")
    await submit("Save changes", "Channel updated")
    await channel.getByText(`Actionable events · sends to ${host}`).waitFor()
    await A.getByRole("switch", { name: "Deliver to pager" }).click()
    await channel.getByText("Turned off", { exact: true }).waitFor()
    await rowMenu("pager", "Remove")
    await confirm("Remove “pager”?", "Remove channel")
    await toast("Channel removed")
    await A.getByText("No external channels").waitFor()
  } finally {
    receiver.close()
  }

  await open("/inbox", "Inbox")
  await A.getByText("No notifications yet").waitFor()
  const invalid = await t.api(A, "PUT", `/api/data-sources/${handbook.id}`, {
    name: "handbook",
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    acl: [{ kind: "user", id: bob }],
  })
  assert(invalid.status === 200, `could not narrow the access list: ${JSON.stringify(invalid)}`)
  const item = A.getByRole("listitem").filter({ hasText: "Workspace needs attention" })
  await item.getByText("garden").waitFor()
  await A.getByText("1 unread notification").waitFor()
  await A.getByRole("link", { name: "Inbox 1 unread" }).waitFor()
  await item.getByRole("button", { name: "Mark “garden” as read" }).click()
  await A.getByText("You're all caught up.").waitFor()
  await A.getByRole("link", { name: "Inbox", exact: true }).waitFor()
  assert(
    (await snapshot()).notifications.every((n) => n.read),
    "mark as read was not saved",
  )
  await item.getByRole("button", { name: "Mark “garden” as unread" }).click()
  await A.getByText("1 unread notification").waitFor()
  await A.getByRole("button", { name: "Mark all as read" }).click()
  await A.getByText("You're all caught up.").waitFor()
  await item.getByRole("link").click()
  await A.getByRole("heading", { name: "General", exact: true, level: 1 }).waitFor()
  await A.getByText("Needs setup").first().waitFor()
})
