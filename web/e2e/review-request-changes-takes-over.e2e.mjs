import { run, assert, ADMIN_PW, USER_PW } from "./lib.mjs"
import { plan } from "./fake-model.mjs"

await run(
  "r23-takeover",
  8580,
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const alice = await t.addUser(A, "alice")
    const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${gid}/members/${me.id}`, { isAdmin: true })
    await t.api(A, "PUT", `/api/groups/${gid}/members/${alice}`, { isAdmin: false })
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team-ws", ownerKind: "group", ownerId: gid })).body.id

    const B = await t.page()
    await t.login(B, "alice", USER_PW)
    t.model.push(plan("1. Run `echo one`."))
    await B.goto(`${t.BASE}/w/${wid}/new`)
    await B.getByLabel("Message to hortus").fill("Print a greeting")
    await B.getByLabel("Message to hortus").press("Enter")
    await B.waitForURL(/\/s\//)
    const approve = B.getByRole("button", { name: "Approve and start" })
    await approve.waitFor()
    assert(await approve.isEnabled(), "precondition: alice can approve the plan of the session she started")

    await A.goto(B.url())
    await A.getByRole("button", { name: "Request changes" }).click()
    await A.getByLabel("What should change?").fill("Also print the date.")
    t.model.push(plan("1. Run `echo one; date`."))
    await A.getByRole("button", { name: "Send back to the agent" }).click()

    const card = B.locator("[data-pending-approval]")
    await card.getByText("echo one; date").waitFor({ timeout: 60000 })
    const note = (await card.innerText()).split("\n").find((line) => /can view this request/.test(line)) ?? ""
    const notified = (await t.api(B, "GET", "/api/snapshot")).body.notifications.filter((n) => n.eventType === "plan_approval_needed").length
    assert(
      await approve.isEnabled(),
      `alice (a member) started the session in a group workspace and could approve its plan. A Workspace Admin pressed "Request changes" with a note; the agent revised the plan — and now alice can no longer approve or send back the plan of her own session: "${note}". Sending the change request quietly made the admin the person driving the session (sessions.current_actor_user_id is set on a plan rejection, which the spec does not list), so the revised plan waits for the admin, and alice — who can't reply while it waits — is not told about it either (she has ${notified} "plan needs approval" notification(s) in all, ${notified - 1} for the revised plan).`,
    )
  },
  { model: true, vm: true },
)
