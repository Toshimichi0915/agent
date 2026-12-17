import { readFileSync, writeFileSync } from "node:fs"

import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"

await run("service-settings", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const admin = (await t.api(A, "GET", "/api/snapshot")).body.me
  const bob = await t.addUser(A, "bob")
  const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
  await t.api(A, "PUT", `/api/groups/${gid}/members/${admin.id}`, { isAdmin: true })
  await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: false })
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team", ownerKind: "group", ownerId: gid })).body.id
  const created = await t.api(A, "POST", `/api/workspaces/${wid}/services`, {
    name: "cache",
    image: "redis:8",
    entrypoint: "",
    command: "",
    ports: [6379],
    env: [],
    credentialIds: [],
    registryCredentialId: null,
    healthcheck: "",
    memoryMb: null,
    stopGraceS: 10,
    mounts: [{ volumeId: null, newName: "cache-data", mountPath: "/data", readOnly: false }],
    enabled: true,
  })
  assert(created.status === 200, `creating a service failed: ${JSON.stringify(created)}`)
  const main = (page) => page.locator("#main")
  const internal = (page) => page.getByRole("switch", { name: "Let services reach internal networks" })

  await A.goto(`${t.BASE}/settings/workspace/${wid}/services`)
  await main(A).getByRole("button", { name: "Actions for cache" }).waitFor()
  await internal(A).click()
  await A.getByText("Services can now reach internal networks", { exact: true }).waitFor()
  const workspace = (await t.api(A, "GET", "/api/snapshot")).body.workspaces.find((w) => w.id === wid)
  assert(workspace.serviceAllowInternalEgress === true, "the internal network setting was not saved")
  await main(A).getByRole("link", { name: "Open Services" }).click()
  await main(A).getByText("and the internal networks this workspace is allowed to reach", { exact: false }).waitFor()

  const B = await t.page()
  await t.login(B, "bob", USER_PW)
  await B.goto(`${t.BASE}/settings/workspace/${wid}/services`)
  await main(B).getByRole("button", { name: "Actions for cache" }).waitFor()
  assert(await internal(B).isDisabled(), "only a System Admin should be able to change internal network access")
  assert(
    (await main(B)
      .getByRole("button", { name: /^(Start|Stop|Restart|Services disk actions)$/ })
      .count()) === 0,
    "a member should not control the service sandbox or its disk",
  )

  await A.goto(`${t.BASE}/settings/admin/workspaces`)
  const sandboxes = main(A).locator("section", { has: A.getByRole("heading", { name: "Service sandboxes" }) })
  await sandboxes.getByRole("link", { name: "team" }).waitFor()
  await sandboxes.getByText("Stopped", { exact: true }).waitFor({ timeout: 20000 })
  const cache = main(A).locator("section", { has: A.getByRole("heading", { name: "Container image cache" }) })
  await cache.getByText("Doesn't count toward any workspace's disk quota.", { exact: false }).waitFor()

  await A.goto(`${t.BASE}/settings/workspace/${wid}/danger`)
  await main(A).getByText("services with their volumes", { exact: false }).waitFor()

  await t.stopDaemon()
  const config = JSON.parse(readFileSync(`${t.HOME}/hortusd.json`, "utf8"))
  config.services = { enabled: false }
  writeFileSync(`${t.HOME}/hortusd.json`, JSON.stringify(config))
  await t.startDaemon()

  await A.goto(`${t.BASE}/w/${wid}/services`)
  await main(A).getByText("Container services are turned off on this hortus server").waitFor()
  await main(A).getByText("services.enabled").waitFor()
  const row = main(A).locator("li", { has: A.getByRole("button", { name: "Actions for cache" }) })
  await row.getByText("Services off", { exact: true }).waitFor()
  await main(A).getByText("It can't start while container services are turned off on this server.").waitFor()
  assert((await main(A).getByRole("button", { name: "Start", exact: true }).count()) === 0, "the sandbox can't be started while the feature is off")
  assert((await main(A).getByRole("button", { name: "New service" }).count()) === 0, "services can't be added while the feature is off")
  await A.getByRole("button", { name: "Actions for cache" }).click()
  assert((await A.getByRole("menuitem", { name: "Edit" }).count()) === 0, "services can't be edited while the feature is off")
  await A.getByRole("menuitem", { name: "Delete" }).click()
  await A.getByRole("alertdialog").getByRole("button", { name: "Delete service" }).click()
  await main(A).getByText("No services yet").waitFor()
  await main(A)
    .getByRole("tab", { name: /Volumes/ })
    .click()
  await A.getByRole("button", { name: "Actions for volume cache-data" }).click()
  await A.getByRole("menuitem", { name: "Delete volume" }).click()
  await A.getByRole("alertdialog").getByRole("textbox").fill("cache-data")
  await A.getByRole("alertdialog").getByRole("button", { name: "Delete volume" }).click()
  await main(A).getByText("No volumes yet").waitFor()
  await A.getByRole("link", { name: "Services & volumes" }).waitFor({ state: "detached" })

  await B.goto(`${t.BASE}/settings/workspace/${wid}/services`)
  await main(B).getByText("Ask a System Admin if you need them.", { exact: false }).waitFor()
})
