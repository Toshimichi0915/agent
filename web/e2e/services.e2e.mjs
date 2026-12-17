import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("services", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const snapshot = async () => (await t.api(A, "GET", "/api/snapshot")).body
  const { me } = await snapshot()
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId: me.id })).body.id
  const cred = await t.api(A, "POST", "/api/credentials", {
    kind: "env",
    scope: `user:${me.id}`,
    name: "pg-password",
    description: "",
    confidentiality: "PRIVATE",
    acl: [{ kind: "user", id: me.id }],
    env: [{ key: "POSTGRES_PASSWORD", value: "hunter2hunter2", secret: true }],
  })
  await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${cred.body.id}`, { enabled: true })
  const main = A.locator("#main")
  const dialog = A.getByRole("dialog")
  const alert = A.getByRole("alertdialog")
  const row = main.locator("li", { has: A.getByRole("button", { name: "Actions for postgres" }) })
  const menu = async (button, item) => {
    await main.getByRole("button", { name: button }).click()
    await A.getByRole("menuitem", { name: item }).click()
  }
  const focused = async (locator) => {
    const el = await locator.elementHandle()
    return A.waitForFunction((el) => el === document.activeElement, el, { timeout: 2000 }).then(
      () => true,
      () => false,
    )
  }

  await A.goto(`${t.BASE}/w/${wid}`)
  await A.getByRole("link", { name: "Services & volumes" }).click()
  await main.getByText("No services yet").waitFor()

  await main.getByRole("button", { name: "New service" }).click()
  await dialog.getByRole("heading", { name: "New service" }).waitFor()
  const add = dialog.getByRole("button", { name: "Add service" })
  const name = dialog.getByLabel("Name", { exact: true })
  await add.click()
  await dialog.getByText("Enter an image, such as postgres:17.").waitFor()
  assert(await focused(name), "submitting an empty form should move focus to the first field with a problem")
  await name.fill("my_db")
  assert((await name.getAttribute("aria-invalid")) === "true", "a bad name should mark the field invalid")
  await name.fill("")
  await dialog.getByText("This service's data is temporary").waitFor()
  const image = dialog.getByLabel("Container image")
  await image.fill("mariadb:11")
  await dialog.getByText("This image needs MYSQL_ROOT_PASSWORD to start").waitFor()
  await dialog.getByRole("button", { name: "Add variable" }).click()
  const variable = dialog.getByLabel("Name of variable 1")
  await variable.fill("discovery.type")
  await dialog.getByText("discovery.type isn't a valid name.", { exact: false }).waitFor()
  await name.fill("search")
  await add.click()
  assert(await focused(variable), "submitting a variable with a bad name should move focus to it")
  await variable.fill("MARIADB_ROOT_PASSWORD")
  await dialog.getByLabel("Value of MARIADB_ROOT_PASSWORD").fill("plain")
  await dialog.getByText("This image needs MYSQL_ROOT_PASSWORD to start").waitFor({ state: "detached" })
  await dialog.getByRole("button", { name: "Remove MARIADB_ROOT_PASSWORD" }).click()
  await image.fill("")
  await name.fill("")

  await dialog.getByRole("button", { name: "PostgreSQL" }).click()
  assert((await name.inputValue()) === "postgres", "the template should fill in a name")
  assert((await dialog.getByLabel("Ports").inputValue()) === "5432", "the template should fill in the port")
  const folder = dialog.getByLabel("Folder inside the container")
  assert((await folder.inputValue()) === "/var/lib/postgresql", "the template should add a volume where the image keeps its data")
  await folder.fill("data")
  await dialog.getByText("Start with /, such as /data.").waitFor()
  await folder.fill("/var/lib/postgresql/data")
  await dialog.getByRole("button", { name: "Add volume", exact: true }).waitFor()
  await folder.fill("/var/lib/postgresql")
  const needed = dialog.getByText("This image needs POSTGRES_PASSWORD to start")
  await needed.waitFor()
  await dialog.getByRole("button", { name: "Add variable" }).click()
  await dialog.getByLabel("Name of variable 1").fill("POSTGRES_PASSWORD")
  assert(await needed.count(), "a password without a value should not count as set")
  await dialog.getByLabel("Value of POSTGRES_PASSWORD").fill("plain")
  await dialog.getByText("POSTGRES_PASSWORD looks like a secret.", { exact: false }).waitFor()
  await dialog.getByRole("button", { name: "Remove POSTGRES_PASSWORD" }).click()
  assert(await focused(dialog.getByRole("button", { name: "Add variable" })), "removing the last variable should move focus to Add variable")
  await dialog.getByRole("button", { name: "Use pg-password" }).click()
  assert(await dialog.getByRole("checkbox", { name: /pg-password/ }).isChecked(), "the suggested credential should be ticked")

  await dialog.getByRole("button", { name: "Redis" }).click()
  await alert.getByRole("heading", { name: "Replace what you entered with the Redis template?" }).waitFor()
  await alert.getByRole("button", { name: "Cancel" }).click()
  await alert.waitFor({ state: "hidden" })
  assert((await name.inputValue()) === "postgres", "keeping what was entered should leave the form alone")
  await add.click()
  await dialog.waitFor({ state: "hidden" })
  await A.getByText("Service added. Downloading its image…", { exact: true }).waitFor()

  let snap = await snapshot()
  let [service] = snap.services
  assert(
    service?.name === "postgres" && service.image === "postgres:17" && service.enabled && service.credentialIds[0] === cred.body.id,
    `unexpected service ${JSON.stringify(service)}`,
  )
  assert(snap.serviceVolumes[0]?.name === "postgres-data", "the template's volume should be created")
  await row.getByText("postgres.service.hortus:5432", { exact: true }).waitFor()
  await row.getByText("Stopped", { exact: true }).waitFor({ timeout: 20000 })
  await main.getByText("The service sandbox could not start.", { exact: false }).waitFor()
  assert(await main.getByRole("button", { name: "Start", exact: true }).isEnabled(), "a Workspace Admin should be able to start the sandbox again")

  const logs = row.getByRole("button", { name: "Logs of postgres" })
  await logs.click()
  await dialog.getByRole("log", { name: "Logs of postgres" }).getByText("Nothing yet.").waitFor()
  await A.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  assert(await focused(logs), "closing the logs should return focus to the Logs button")

  const connect = row.getByRole("button", { name: "Connect to postgres" })
  await connect.click()
  await dialog.getByText("The service sandbox is stopped, so nothing can connect until a Workspace Admin starts it.").waitFor()
  await dialog.getByText(/^ssh -N -L 5432:postgres\.service\.hortus:5432 /).waitFor()
  await dialog.getByRole("button", { name: "Close" }).click()
  await dialog.waitFor({ state: "hidden" })
  assert(await focused(connect), "closing the connection details should return focus to the Connect button")

  await menu("Actions for postgres", "Edit")
  await dialog.getByRole("heading", { name: "Edit postgres" }).waitFor()
  await name.fill("db")
  await dialog.getByRole("button", { name: "Save" }).click()
  await alert.getByText("postgres.service.hortus stops working.", { exact: false }).waitFor()
  await alert.getByRole("button", { name: "Cancel" }).click()
  await alert.waitFor({ state: "hidden" })
  await name.fill("postgres")
  await dialog.getByLabel("Ports").fill("5432, 70000")
  await dialog.getByText("Enter ports from 1 to 65535, separated by commas.").waitFor()
  await dialog.getByLabel("Ports").fill("5432, 5433")
  await dialog.getByRole("button", { name: "Save" }).click()
  await dialog.waitFor({ state: "hidden" })
  await row.getByText("postgres.service.hortus:5433", { exact: true }).waitFor()

  const tab = main.getByRole("tab", { name: /Volumes/ })
  await tab.click()
  await main.getByText("Used by postgres at /var/lib/postgresql", { exact: false }).waitFor()
  await main.getByRole("button", { name: "Actions for volume postgres-data" }).click()
  const blocked = A.getByRole("menuitem", { name: /Delete volume/ })
  await blocked.getByText("postgres uses it. Remove it from the service first.").waitFor()
  assert((await blocked.getAttribute("aria-disabled")) === "true", "a volume in use should not be deletable")
  await A.keyboard.press("Escape")

  await main.getByRole("tab", { name: "Services" }).click()
  await menu("Actions for postgres", "Turn off")
  await alert.getByRole("button", { name: "Turn off" }).click()
  await row.getByText("Off", { exact: true }).waitFor()
  await menu("Actions for postgres", "Delete")
  await alert.getByText("Its volume postgres-data is kept", { exact: false }).waitFor()
  await alert.getByRole("button", { name: "Delete service" }).click()
  await main.getByText("No services yet").waitFor()
  assert(await A.evaluate(() => document.activeElement !== document.body), "focus should not be lost after deleting the last service")

  await tab.click()
  await main.getByText("Last used by postgres", { exact: false }).waitFor()
  await menu("Actions for volume postgres-data", "Delete volume")
  const confirm = alert.getByRole("button", { name: "Delete volume" })
  assert(await confirm.isDisabled(), "deleting a volume should need its name")
  await alert.getByRole("textbox").fill("postgres-data")
  await confirm.click()
  await main.getByText("No volumes yet").waitFor()
  assert(await A.evaluate(() => document.activeElement !== document.body), "focus should not be lost after deleting the last volume")
  snap = await snapshot()
  ;[service] = snap.services
  assert(!service && !snap.serviceVolumes.length, "the service and its volume should be gone")

  await A.setViewportSize({ width: 380, height: 800 })
  await main.getByRole("tab", { name: "Services" }).click()
  await main.getByRole("button", { name: "New service" }).click()
  await dialog.getByRole("button", { name: "MongoDB" }).click()
  const overflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)
  assert(overflow <= 0, `the form should fit a 380 px screen, but overflows by ${overflow} px`)
  await dialog.getByRole("button", { name: "Cancel" }).click()
})
