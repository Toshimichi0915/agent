import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "web-apps",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "hosting", ownerKind: "user", ownerId: me.id })).body.id
    const sites = async () => (await t.api(A, "GET", "/api/snapshot")).body.webSites
    const main = A.locator("#main")
    const dialog = A.getByRole("dialog")
    const alert = A.getByRole("alertdialog")
    const row = (name) => main.locator("li", { has: A.getByRole("button", { name: `Actions for ${name}` }) })
    const rowMenu = async (name, item) => {
      await A.getByRole("button", { name: `Actions for ${name}` }).click()
      await A.getByRole("menuitem", { name: item }).click()
    }

    await A.goto(`${t.BASE}/w/${wid}`)
    await A.getByRole("link", { name: "Web apps" }).click()
    await main.getByRole("heading", { name: "Web apps", level: 1 }).waitFor()
    await main.getByText("No web apps yet").waitFor()

    await main.getByRole("button", { name: "New web app" }).click()
    await dialog.getByRole("heading", { name: "New web app" }).waitFor()
    const add = dialog.getByRole("button", { name: "Add app" })
    assert(await add.isDisabled(), "an empty app should not be submittable")
    assert((await dialog.getByLabel("Port").inputValue()) === "3000", "the port should default to 3000")

    await dialog.getByLabel("Name").fill("my app")
    await dialog.getByText("Use only letters, digits, - and _ (no spaces), at most 64 characters.").waitFor()
    assert((await dialog.getByLabel("Name").getAttribute("aria-invalid")) === "true", "a bad name should mark the field invalid")
    await dialog.getByLabel("Name").fill("dash")
    await dialog.getByLabel("Start command").fill("npm start")
    await dialog.getByLabel("Port").fill("80")
    await dialog.getByText("Use a port from 1024 to 65535.").waitFor()
    assert(await add.isDisabled(), "a bad port should block saving")
    await dialog.getByLabel("Port").fill("3000")
    await dialog.getByLabel("Folder").fill("../outside")
    await dialog.getByText("The folder must be inside the workspace (no ..).").waitFor()
    await dialog.getByLabel("Folder").fill("web")
    await dialog.getByLabel("Address").fill("-bad")
    await dialog.getByText("Use lowercase letters, digits and -, and don't start or end with -.").waitFor()
    await dialog.getByLabel("Address").fill("dash")
    await dialog.getByText(".apps.test").waitFor()
    await dialog.getByLabel("Anyone with the link").check()
    await dialog.getByText("Public apps are on the open internet").waitFor()
    assert(await add.isEnabled(), "a valid app should be submittable")

    await add.click()
    await alert.getByRole("heading", { name: "Make this app public?" }).waitFor()
    await alert.getByRole("button", { name: "Cancel" }).click()
    await alert.waitFor({ state: "hidden" })
    assert(await dialog.isVisible(), "cancelling the public warning should keep the form open")
    await add.click()
    await alert.getByRole("button", { name: "Make public" }).click()
    await dialog.waitFor({ state: "hidden" })
    await A.getByText("App added. It's starting…", { exact: true }).waitFor()

    let [site] = await sites()
    assert(
      site?.name === "dash" && site.subdomain === "dash" && site.cwd === "web" && site.port === 3000 && site.visibility === "public" && site.enabled,
      `unexpected site ${JSON.stringify(site)}`,
    )
    const dash = row("dash")
    await dash.getByText("Public", { exact: true }).waitFor()
    await dash.getByText(/^dash\.apps\.test:\d+$/).waitFor()
    await dash.getByText("Port 3000 · /workspace/web · npm start").waitFor()
    await dash.getByText("Stopped", { exact: true }).waitFor({ timeout: 20000 })
    await main.getByText("The web sandbox could not start. Try again; if it keeps failing, ask a System Admin to check the hortusd log.").waitFor()
    assert(await main.getByRole("button", { name: "Start" }).isEnabled(), "a Workspace Admin should be able to start a stopped web sandbox")

    await main.getByRole("button", { name: "New web app" }).click()
    await dialog.getByLabel("Name").fill("dash")
    await dialog.getByText("This workspace already has an app named dash.").waitFor()
    assert((await dialog.getByLabel("Port").inputValue()) === "3001", "a new app should get a port no other app uses")
    await dialog.getByLabel("Port").fill("3000")
    await dialog.getByText("dash already uses this port.").waitFor()
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await dialog.waitFor({ state: "hidden" })

    await rowMenu("dash", "Edit")
    await dialog.getByRole("heading", { name: "Edit dash" }).waitFor()
    assert((await dialog.getByLabel("Start command").inputValue()) === "npm start", "editing should start from the saved command")
    await dialog.getByLabel("Port").fill("3005")
    await dialog.getByLabel("Workspace members").check()
    await dialog.getByRole("button", { name: "Save" }).click()
    await dialog.waitFor({ state: "hidden" })
    await dash.getByText("Port 3005 · /workspace/web · npm start").waitFor()
    await dash.getByText("Members only", { exact: true }).waitFor()
    ;[site] = await sites()
    assert(site.port === 3005 && site.visibility === "private" && site.subdomain === "dash", `the edit was not saved: ${JSON.stringify(site)}`)

    await dash.getByRole("button", { name: "Logs of dash" }).click()
    await dialog.getByRole("heading", { name: /Logs of dash/ }).waitFor()
    await dialog.getByRole("log", { name: "Logs of dash" }).getByText("Nothing yet.").waitFor()
    await A.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    assert(
      await dash.getByRole("button", { name: "Logs of dash" }).evaluate((el) => el === document.activeElement),
      "closing the logs should return focus to the Logs button",
    )

    await rowMenu("dash", "Turn off")
    await alert.getByRole("button", { name: "Turn off" }).click()
    await A.getByText("Turned off", { exact: true }).waitFor()
    await dash.getByText("Off", { exact: true }).waitFor()
    ;[site] = await sites()
    assert(!site.enabled, "turning off should be saved")

    await rowMenu("dash", "Delete")
    await alert.getByRole("button", { name: "Delete app" }).click()
    await main.getByText("No web apps yet").waitFor()
    assert((await sites()).length === 0, "the app should be deleted")
    assert(await A.evaluate(() => document.activeElement !== document.body), "focus should not be lost after deleting the last app")

    await A.setViewportSize({ width: 380, height: 800 })
    await main.getByRole("button", { name: "New web app" }).click()
    await dialog.getByLabel("Name").fill("narrow")
    await dialog.getByLabel("Start command").fill("node server.js")
    const overflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)
    assert(overflow <= 0, `the form should fit a 380 px screen, but overflows by ${overflow} px`)
    await dialog.getByRole("button", { name: "Cancel" }).click()
  },
  { model: false, vm: false, config: { web: { base_domain: "apps.test" } } },
)
