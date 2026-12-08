import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r11-pick", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const id = (
    await t.api(A, "POST", "/api/credentials", {
      scope: "global",
      kind: "env",
      name: "deploy-token",
      description: "",
      confidentiality: "PRIVATE",
      acl: [{ kind: "user", id: me.id }],
      targetDomains: [],
      env: [{ key: "DEPLOY", value: "x", secret: true }],
    })
  ).body.id
  await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${id}`)

  await A.goto(`${t.BASE}/w/${wid}/new`)
  await A.getByRole("button", { name: /How to start/ }).click()
  await A.getByRole("menuitemradio", { name: /Start working/ }).click()
  await A.getByRole("button", { name: /Credentials and connectors/ }).click()
  const popup = A.getByRole("dialog")
  await popup.getByText("deploy-token").waitFor()
  const name = await popup.evaluate((el) => {
    const label = el.getAttribute("aria-label")
    const by = el.getAttribute("aria-labelledby")
    return (
      label ||
      (by
        ? by
            .split(" ")
            .map((x) => document.getElementById(x)?.textContent ?? "")
            .join(" ")
        : "")
    ).trim()
  })
  assert(name, 'the access picker opens as a dialog with no accessible name, so a screen reader announces only "dialog" and lands on the first checkbox')
})
