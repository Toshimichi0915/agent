import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("service-approval", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const admin = (await t.api(A, "GET", "/api/snapshot")).body.me
  const bob = await t.addUser(A, "bob")
  const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
  await t.api(A, "PUT", `/api/groups/${gid}/members/${admin.id}`, { isAdmin: true })
  await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: false })
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team", ownerKind: "group", ownerId: gid })).body.id

  const reason = "The shop needs a cache."
  const args = { name: "cache", image: "redis:8", ports: [6379], volumes: [{ name: "cache-data", mount_path: "/data" }], reason }
  const service = {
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
    fromMode: "execution",
  }
  const spare = { ...service, name: "spare", mounts: [{ ...service.mounts[0], newName: "gone" }], enabled: false }
  const { body: old } = await t.api(A, "POST", `/api/workspaces/${wid}/services`, spare)
  const [gone] = (await t.api(A, "GET", "/api/snapshot")).body.serviceVolumes
  await t.api(A, "DELETE", `/api/workspaces/${wid}/services/${old.id}`)
  const deleted = await t.api(A, "DELETE", `/api/workspaces/${wid}/volumes/${gone.id}`)
  assert(deleted.status === 200, `deleting the volume failed: ${JSON.stringify(deleted)}`)
  t.db((db) =>
    seedSession(db, {
      id: "s_gone",
      workspaceId: wid,
      userId: admin.id,
      title: "Use the old volume",
      status: "awaiting_approval",
      mode: "execution",
      events: [["execution", "user_msg", { text: "Use the old volume", userId: admin.id, attachmentIds: [] }]],
      approval: {
        kind: "service_register",
        payload: {
          callId: "r1",
          reason,
          service: { ...service, name: "other", mounts: [{ volumeId: gone.id, newName: "", mountPath: "/data", readOnly: true }] },
          review: { warnings: [], taintedOrigin: false },
        },
      },
    }),
  )
  t.db((db) =>
    seedSession(db, {
      id: "s_cache",
      workspaceId: wid,
      userId: bob,
      title: "Add a cache",
      status: "awaiting_approval",
      mode: "execution",
      events: [
        ["execution", "user_msg", { text: "Add a cache", userId: bob, attachmentIds: [] }],
        ["execution", "tool_call", { callId: "r1", name: "request_service", args }],
      ],
      approval: { kind: "service_register", payload: { callId: "r1", reason, service, review: { warnings: [], taintedOrigin: false } } },
    }),
  )
  const cardOf = (page) => page.locator("#main section", { has: page.getByRole("heading", { name: "Request to add a service" }) })

  const B = await t.page()
  await t.login(B, "bob", USER_PW)
  await B.goto(`${t.BASE}/w/${wid}/s/s_cache`)
  await cardOf(B).getByText(reason).waitFor()
  await cardOf(B).getByText("cache-data (new) at /data").waitFor()
  await cardOf(B).getByText("cache", { exact: true }).waitFor()
  assert((await cardOf(B).getByRole("textbox").count()) === 0, "a member who can't approve should not be able to edit the request")
  assert(await cardOf(B).getByRole("button", { name: "Approve and start service" }).isDisabled(), "a member should not be able to approve a service")
  assert(await cardOf(B).getByRole("button", { name: "Reject" }).isEnabled(), "a member should still be able to reject")
  await cardOf(B)
    .getByText(/can approve a service\. You can still reject it\./)
    .waitFor()

  await A.goto(`${t.BASE}/w/${wid}/s/s_gone`)
  await cardOf(A).getByText("This volume no longer exists.").waitFor()
  const volume = cardOf(A).getByLabel("Volume 1: Volume")
  assert((await volume.evaluate((el) => el.selectedOptions[0].textContent)) === "No longer available", "a deleted volume should be shown as such")
  await volume.selectOption({ label: "Create a new volume" })
  await cardOf(A).getByText("This volume no longer exists.").waitFor({ state: "detached" })
  assert(
    await cardOf(A).getByRole("button", { name: "Approve and start service" }).isEnabled(),
    "picking a new volume instead of a deleted one should make the request approvable",
  )

  await A.goto(`${t.BASE}/w/${wid}/s/s_cache`)
  const approve = cardOf(A).getByRole("button", { name: "Approve and start service" })
  await cardOf(A).getByLabel("Folder inside the container").fill("data")
  await cardOf(A).getByText("Start with /, such as /data.").waitFor()
  assert(await approve.isDisabled(), "an invalid folder should block approval")
  const why = cardOf(A).getByText("To approve this, fix the problem under Volumes first.")
  await why.waitFor()
  assert((await approve.getAttribute("aria-describedby")) === (await why.getAttribute("id")), "the button should say why it is disabled")
  await cardOf(A).getByLabel("Folder inside the container").fill("/data")
  await why.waitFor({ state: "detached" })
  await A.route("**/api/snapshot", async (route) => {
    const snapshot = await (await route.fetch()).json()
    snapshot.serviceSettings.maxServicesPerWorkspace = 0
    await route.fulfill({ json: snapshot })
  })
  await A.reload()
  await approve.waitFor()
  const explanation = await approve.evaluate((button) => document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent)
  assert(explanation?.includes("A workspace can have at most"), `at the limit, the button should say why it is disabled, but says ${explanation}`)
  await A.unrouteAll({ behavior: "ignoreErrors" })
  await A.reload()
  await cardOf(A).getByLabel("Command").fill("redis-server --appendonly yes")
  await approve.click()
  await A.getByText("Approved. The service is starting.", { exact: true }).waitFor()
  await cardOf(A)
    .getByText(/Approved with changes by admin/)
    .waitFor()
  await cardOf(A)
    .getByRole("button", { name: /Request to add a service/ })
    .click()
  await cardOf(A).getByText("admin changed the settings before approving.").waitFor()
  await cardOf(A).getByText("The agent asked for: Default of the image").waitFor()
  await cardOf(A).getByText("cache-data (new) at /data").waitFor()
  const saved = (await t.api(A, "GET", "/api/snapshot")).body.services[0]
  assert(saved?.command === "redis-server --appendonly yes" && saved.enabled, `the approved service was not saved as edited: ${JSON.stringify(saved)}`)

  await B.goto(`${t.BASE}/inbox/requests?type=service_register`)
  await B.locator("#main")
    .getByRole("button", { name: /cache \(redis:8\)/ })
    .click()
  await B.getByRole("dialog").getByText("redis-server --appendonly yes").waitFor()
  await B.getByRole("dialog").getByText("The agent asked for: Default of the image").waitFor()
  await B.setViewportSize({ width: 380, height: 800 })
  const wider = await B.getByRole("dialog").evaluate((el) => el.scrollWidth - el.clientWidth)
  assert(wider <= 0, `a past service request should fit a 380 px wide screen, but is ${wider} px too wide`)
  await B.setViewportSize({ width: 1280, height: 800 })
  await B.keyboard.press("Escape")

  await B.goto(`${t.BASE}/w/${wid}/services`)
  await B.getByText("Only Workspace Admins can add, change, update or turn off services.", { exact: false }).waitFor()
  assert((await B.getByRole("button", { name: "New service" }).count()) === 0, "a member should not be offered to add services")
  await B.getByRole("button", { name: "Actions for cache" }).click()
  await B.getByRole("menuitem", { name: "View settings" }).waitFor()
  assert((await B.getByRole("menuitem", { name: /Edit|Delete|Turn off|Update image/ }).count()) === 0, "a member should not be offered to change services")
  await B.getByRole("menuitem", { name: "View settings" }).click()
  await B.getByRole("dialog").getByText("redis-server --appendonly yes").waitFor()
  await B.keyboard.press("Escape")
  await B.getByRole("tab", { name: /Volumes/ }).click()
  await B.getByText("cache-data").waitFor()
  assert((await B.getByRole("button", { name: "Actions for volume cache-data" }).count()) === 0, "a member should not be offered to delete volumes")
})
