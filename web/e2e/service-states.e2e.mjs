import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("service-states", async (t) => {
  const A = await t.page("light", { width: 380, height: 800 })
  await t.login(A, "admin", ADMIN_PW)
  const { me } = (await t.api(A, "GET", "/api/snapshot")).body
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId: me.id })).body.id
  const credential = { name: "cache-key", description: "", kind: "env", confidentiality: "PUBLIC", scope: "global", env: [{ key: "KEY", value: "secret-1" }] }
  const { id: key } = (await t.api(A, "POST", "/api/credentials", credential)).body
  await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${key}`)
  const login = [
    { key: "REGISTRY_USERNAME", value: "shop" },
    { key: "REGISTRY_PASSWORD", value: "secret-2" },
  ]
  const { id: registry } = (await t.api(A, "POST", "/api/credentials", { ...credential, name: "registry", env: login })).body
  await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${registry}`)
  await t.api(A, "POST", `/api/workspaces/${wid}/services`, {
    name: "cache",
    image: "redis:8",
    ports: [80, 443, 8080],
    credentialIds: [key],
    registryCredentialId: registry,
    enabled: true,
  })
  await t.api(A, "POST", `/api/workspaces/${wid}/services`, {
    name: "productsearchforthewholeshopanditswarehouse",
    image: "opensearchproject/opensearch:2",
    ports: [9200],
    mounts: [{ volumeId: null, newName: "product-search-index-data", mountPath: "/usr/share/opensearch/data", readOnly: false }],
    enabled: false,
  })
  const running = { process: { state: "running", exitCode: null }, lastError: null }
  const failed = { process: null, lastError: "image_pull_failed" }
  let now = running
  let afterRestart = running
  let restarts = 0
  await A.route("**/api/snapshot", async (route) => {
    const snapshot = await (await route.fetch()).json()
    snapshot.services = snapshot.services.map((s) => (s.name === "cache" ? { ...s, ...now } : s))
    snapshot.serviceSandboxes = [{ workspaceId: wid, status: "running", error: null, since: new Date().toISOString(), services: ["cache"] }]
    await route.fulfill({ json: snapshot })
  })
  await A.route("**/services/*/restart", (route) => {
    restarts++
    return route.fulfill({ json: afterRestart })
  })
  const main = A.locator("#main")
  const alert = A.getByRole("alertdialog")
  const row = main.locator("li", { has: A.getByRole("button", { name: "Actions for cache" }) })
  const choose = async (item) => {
    await A.getByRole("button", { name: "Actions for cache" }).click()
    await A.getByRole("menuitem", { name: item }).click()
  }
  const cancelled = async (item) => {
    await choose(item)
    const text = await alert.innerText()
    await alert.getByRole("button", { name: "Cancel" }).click()
    await alert.waitFor({ state: "hidden" })
    return text
  }

  await A.goto(`${t.BASE}/w/${wid}/services`)
  await row.getByText("Running", { exact: true }).waitFor()
  const widest = await main.locator("li *").evaluateAll((all) => Math.max(...all.map((el) => el.getBoundingClientRect().right)))
  assert(widest <= 380, `the list should fit a 380 px screen, but reaches ${Math.round(widest)} px`)

  for (const item of ["Turn off", "Update image", "Restart service"]) {
    const text = await cancelled(item)
    assert(text.includes("cache has no volume and loses its data."), `"${item}" deletes what the service stored, but says only: ${text}`)
  }
  assert(restarts === 0, "cancelling should not restart the service")

  const restart = async (answer, message) => {
    afterRestart = answer
    await choose("Restart service")
    await alert.getByRole("button", { name: "Restart" }).click()
    await A.getByText(message, { exact: false }).first().waitFor()
  }
  await restart(
    { ...running, lastError: "image_pull_failed" },
    "cache was not restarted because its image could not be downloaded. The previous version keeps running.",
  )
  await restart({ process: { state: "updating", exitCode: null }, lastError: null }, "cache is still downloading its image.")
  await restart(running, "cache restarted")

  now = failed
  await A.reload()
  await row.getByText("Download failed", { exact: true }).waitFor()
  await row.getByText("then restart the service or update its image.", { exact: false }).waitFor()
  await A.getByRole("button", { name: "Actions for cache" }).click()
  assert((await A.getByRole("menuitem", { name: "Update image" }).getAttribute("aria-disabled")) !== "true", "a failed download can be tried again")
  await A.keyboard.press("Escape")
  await row.getByRole("button", { name: "Connect to cache" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByText("The image of this service could not be downloaded, so nothing can connect.", { exact: false }).waitFor()
  const local = (await dialog.getByText(/^ssh -N -L /).allInnerTexts()).map((command) => command.match(/-L (\S+) /)[1])
  const expected = ["8081:cache.service.hortus:80", "8443:cache.service.hortus:443", "8080:cache.service.hortus:8080"]
  assert(local.join() === expected.join(), `every port needs its own local port: ${local.join(", ")}`)
  await A.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })

  now = { process: null, lastError: null, resolvedDigest: null }
  await A.reload()
  await row.getByText("Downloading its image. The service starts afterwards.").waitFor()
  for (const [menu, item] of [
    ["Actions for cache", /Restart service/],
    ["Services disk actions", /Remove unused images/],
  ]) {
    await A.getByRole("button", { name: menu }).click()
    const disabled = await A.getByRole("menuitem", { name: item }).getAttribute("aria-disabled")
    assert(disabled === "true", `${item} can't work during the first download`)
    await A.keyboard.press("Escape")
  }

  now = running
  await A.reload()
  await row.getByRole("button", { name: "Logs of cache" }).click()
  await dialog.getByRole("button", { name: "Restart service" }).focus()
  now = { process: { state: "updating", exitCode: null }, lastError: null }
  await t.api(A, "PATCH", `/api/workspaces/${wid}`, { name: "shop-2" })
  await dialog.getByText("An update is in progress.").waitFor()
  assert(await dialog.evaluate((el) => el.contains(document.activeElement)), "an update by someone else should not take the focus out of the logs")
  await A.keyboard.press("Escape")

  let finish
  for (const path of ["**/services/*/enabled", "**/services/*/pull", "**/service-sandbox/stop"])
    await A.route(path, async (route) => {
      await new Promise((resolve) => (finish = resolve))
      await route.fulfill({ json: {} })
    })
  await A.getByRole("button", { name: "Actions for productsearchforthewholeshopanditswarehouse" }).click()
  await A.getByRole("menuitem", { name: "Turn on" }).click()
  const waiting = A.getByText("Turning on productsearchforthewholeshopanditswarehouse…", { exact: true }).first()
  await waiting.waitFor()
  assert(await waiting.evaluate((el) => el.scrollWidth <= el.clientWidth), "a long name should not run out of the notice")
  await A.waitForTimeout(5000)
  assert(await waiting.isVisible(), "a slow start should stay visible until it is done")
  const menuButton = A.getByRole("button", { name: "Toggle Sidebar" }).first()
  for (const width of [768, 932, 1024, 380]) {
    await A.setViewportSize({ width, height: 800 })
    const free = await menuButton.evaluate((button) => {
      const { x, y, width, height } = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
    })
    assert(free, `the notice should not cover the menu button at ${width} px`)
  }
  finish()
  await A.getByText("Turned on productsearchforthewholeshopanditswarehouse. It's starting…", { exact: true }).first().waitFor()
  await waiting.waitFor({ state: "detached" })
  now = running
  await A.reload()
  const slow = async (button, progress, done) => {
    await alert.getByRole("button", { name: button }).click()
    await A.getByText(progress, { exact: true }).first().waitFor()
    finish()
    await A.getByText(done, { exact: true }).first().waitFor()
  }
  await choose("Update image")
  await slow("Update image", "Updating cache…", "Downloading the newest image of cache…")
  await main.getByRole("button", { name: "Stop", exact: true }).click()
  await slow("Stop", "Stopping the service sandbox…", "Service sandbox stopped")

  const asked = async () => {
    const text = await alert.innerText()
    await alert.getByRole("button", { name: "Cancel" }).click()
    await alert.waitFor({ state: "hidden" })
    return text
  }
  await A.goto(`${t.BASE}/settings/workspace/${wid}/resources`)
  await A.getByRole("switch", { name: /cache-key/ }).click()
  const turnedOff = await asked()
  await A.goto(`${t.BASE}/settings/admin/credentials`)
  await A.getByRole("button", { name: "Actions for cache-key" }).click()
  await A.getByRole("menuitem", { name: "Delete" }).click()
  const removed = await asked()
  for (const text of [turnedOff, removed])
    assert(text.includes("cache has no volume and loses its data."), `taking the credential away deletes what the service stored, but says only: ${text}`)
  await A.getByRole("button", { name: "Actions for cache-key" }).click()
  await A.getByRole("menuitem", { name: "Edit" }).click()
  await dialog.getByText("New values restart the services that use it: cache. cache has no volume and loses its data.", { exact: false }).waitFor()
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await dialog.waitFor({ state: "hidden" })
  await A.getByRole("button", { name: "Actions for registry" }).click()
  await A.getByRole("menuitem", { name: "Edit" }).click()
  await dialog.getByLabel("Name", { exact: true }).first().waitFor()
  assert((await dialog.getByText("New values restart", { exact: false }).count()) === 0, "a new registry password doesn't restart the service")
})
