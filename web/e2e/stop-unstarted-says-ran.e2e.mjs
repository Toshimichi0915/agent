import { existsSync } from "node:fs"

import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "r17-unst",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    t.model.push({
      text: "I'll build first, then publish.",
      tools: [
        { name: "Bash", input: { command: "sleep 120" } },
        { name: "Bash", input: { command: "touch /workspace/published.txt" } },
      ],
    })
    const started = await t.api(A, "POST", `/api/workspaces/${wid}/sessions`, {
      text: "Build and publish",
      attachmentIds: [],
      entryMode: "direct_execution",
      credentialIds: [],
      mcpServerIds: [],
    })
    assert(started.status === 200, `could not start a session: ${JSON.stringify(started)}`)
    await A.goto(`${t.BASE}/w/${wid}/s/${started.body.id}`)
    const conversation = A.locator("#conversation")
    await conversation.getByRole("img", { name: "In progress" }).first().waitFor({ timeout: 120000 })
    await A.waitForTimeout(1500)
    const second = conversation.getByRole("button", { name: /published\.txt/ })
    const queued =
      (await second.getAttribute("aria-label").catch(() => null)) ??
      (await second.evaluate((el) => el.textContent + (el.querySelector("[aria-label]")?.getAttribute("aria-label") ?? "")))
    await A.getByRole("button", { name: /Stop the agent/ }).click()
    await A.locator("#main").getByText("Waiting for you", { exact: true }).first().waitFor()
    await second.waitFor()
    const label = (await second.innerText()).replace(/\s+/g, " ").trim()
    await second.click()
    const detail = (await conversation.innerText()).replace(/\s+/g, " ")
    assert(!existsSync(`${t.HOME}/workspaces/${wid}/workspace/published.txt`), "control: the second command must not have run")
    assert(
      !/^Ran\b/.test(label) && !/may have been partly done/.test(detail),
      `the agent answered with two commands ("sleep 120", then "touch /workspace/published.txt"); the person pressed Stop while the first was running, so the second never started. The transcript still lists it as "${label}" and, expanded, says "This was stopped before it finished. It may have been partly done." — the person is told the publish step ran and may have half-happened, the opposite of the round-16 rule that a call that never ran reads "Tried to run … · Not run". (While the first command was still running, the waiting second one already read ${JSON.stringify(queued)}: a spinner and "Ran" on a command that had not started.)`,
    )
  },
  { model: true, vm: true },
)
