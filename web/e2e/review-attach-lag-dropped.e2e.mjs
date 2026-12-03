import { run, assert, ADMIN_PW } from "./lib.mjs"
import { say } from "./fake-model.mjs"

await run(
  "r6-att-lag",
  7708,
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    await A.goto(`${t.BASE}/w/${wid}/new`)
    const composer = A.getByLabel("Message to hortus")
    await composer.fill("Summarize the attached report")

    let armed = 0
    await A.route("**/api/snapshot", async (route) => {
      if (armed) await new Promise((done) => setTimeout(done, armed++ === 1 ? 300 : 2500))
      await route.continue()
    })
    armed = 1
    await A.getByLabel("Files to attach").setInputFiles({ name: "report.txt", mimeType: "text/plain", buffer: Buffer.from("hello\n") })
    await A.getByRole("status").filter({ hasText: "Uploading" }).waitFor()
    await A.getByRole("status").filter({ hasText: "Uploading" }).waitFor({ state: "hidden" })
    const chip = await A.getByRole("button", { name: "Remove attachment report.txt" }).count()
    const sendable = await A.getByRole("button", { name: "Send message" }).isEnabled()
    t.model.push(say("ok"))
    await composer.press("Enter")
    await A.waitForURL(/\/s\//, { timeout: 10000 })
    armed = 0
    const sid = A.url().split("/s/")[1]
    const detail = (await t.api(A, "GET", `/api/sessions/${sid}?after=0`)).body
    const first = detail.events.find((e) => e.kind === "user_msg")
    const uploads = (await t.api(A, "GET", "/api/snapshot")).body.uploads.filter((u) => u.filename === "report.txt")
    assert(
      (first?.payload.attachmentIds ?? []).length === 1,
      `when the snapshot refresh after an upload is slower than ~150 ms, “Uploading…” disappears before the file's chip does (chip shown: ${chip > 0}, Send enabled: ${sendable}); pressing Enter in that gap starts the session without the file (attachmentIds ${JSON.stringify(first?.payload.attachmentIds)}), with no message, and the upload is left behind in Files > Uploads (${uploads.length} copy). Before round 5 the composer sent every attached id`,
    )
  },
  { model: true },
)
