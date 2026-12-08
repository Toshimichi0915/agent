import { say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "r5-gone-att",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByLabel("Files to attach").setInputFiles({ name: "report.txt", mimeType: "text/plain", buffer: Buffer.from("hello\n") })
    await A.getByRole("button", { name: "Remove attachment report.txt" }).waitFor()
    const upload = (await t.api(A, "GET", "/api/snapshot")).body.uploads.find((u) => u.filename === "report.txt")

    const B = await t.page()
    await t.login(B, "admin", ADMIN_PW)
    await B.goto(`${t.BASE}/w/${wid}/files?tab=uploads`)
    await B.getByRole("button", { name: "Delete report.txt" }).click()
    await B.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click()
    await B.getByRole("button", { name: "Delete report.txt" }).waitFor({ state: "hidden" })
    assert(!(await t.api(A, "GET", "/api/snapshot")).body.uploads.some((u) => u.id === upload.id), "setup: the upload was not deleted")

    await A.getByRole("button", { name: "Remove attachment report.txt" }).waitFor({ state: "hidden" })
    t.model.push(say("ok"))
    await A.getByLabel("Message to hortus").fill("Start without the file then")
    await A.getByRole("button", { name: "Send message" }).click()
    const started = await A.waitForURL(/\/s\//, { timeout: 5000 }).then(
      () => true,
      () => false,
    )
    const error = (await A.locator("body").innerText()).includes("An attached file no longer exists. Remove it and try again.")
    assert(
      started,
      `after a teammate (or another tab) deleted an upload from Files > Uploads, the composer no longer shows the attachment chip but still sends its id: the send fails with ${error ? "“An attached file no longer exists. Remove it and try again.”" : "an error"} and there is nothing left to remove, so every further send fails the same way until the page is left`,
    )
  },
  { model: true },
)
