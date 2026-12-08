import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "rv3-clash2",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    for (const name of ["staging-token", "prod-token"]) {
      const cid = (
        await t.api(A, "POST", "/api/credentials", {
          scope: "global",
          kind: "env",
          name,
          description: "",
          confidentiality: "PRIVATE",
          acl: [{ kind: "user", id: me.id }],
          targetDomains: [],
          env: [{ key: "GH_TOKEN", value: "x", secret: true }],
        })
      ).body.id
      await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${cid}`)
    }
    await A.goto(`${t.BASE}/w/${wid}/apps`)
    await A.getByRole("button", { name: "New web app" }).first().click()
    const dialog = A.getByRole("dialog")
    await dialog.getByRole("checkbox", { name: /staging-token/ }).click()
    await dialog.getByRole("checkbox", { name: /prod-token/ }).click()
    await dialog
      .getByText(/set the same variable/)
      .first()
      .waitFor()
    const said = await dialog.getByText(/set the same variable/).allInnerTexts()
    assert(
      said.length === 1,
      `ticking two credentials that both set GH_TOKEN shows the same problem ${said.length} times under the checklist: ${JSON.stringify(said)}`,
    )
  },
  { model: false, vm: false, config: { web: { base_domain: "apps.test" } } },
)
