import { chromium } from "playwright-core"
import { spawn, execFileSync } from "node:child_process"
import { rmSync, mkdirSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "")
const HOME = `${ROOT}/.tmp/e2e-home`
const PORT = Number(process.env.HORTUS_E2E_PORT ?? 7453)
const BASE = `http://localhost:${PORT}`
const SHOTS = `${ROOT}/.tmp/e2e-shots`
const env = { ...process.env, HORTUS_HOME: HOME }
const ADMIN_PW = "correct horse battery"

rmSync(HOME, { recursive: true, force: true })
rmSync(SHOTS, { recursive: true, force: true })
mkdirSync(SHOTS, { recursive: true })
mkdirSync(HOME, { recursive: true })
writeFileSync(`${HOME}/hortusd.json`, JSON.stringify({ console: { listen: `127.0.0.1:${PORT}`, base_url: BASE } }))

const daemon = spawn("node", ["src/daemon/main.ts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] })
let daemonLog = ""
daemon.stdout.on("data", (d) => (daemonLog += d))
daemon.stderr.on("data", (d) => (daemonLog += d))
await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error(`daemon did not start:\n${daemonLog}`)), 10000)
  daemon.stdout.on("data", () => daemonLog.includes("listening") && (clearTimeout(t), res()))
})

const problems = []
const tolerated = []
const visited = new Map()
const requests = []
let shot = 0

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true })

async function open(label, colorScheme, viewport = { width: 1360, height: 900 }) {
  const context = await browser.newContext({ colorScheme, viewport })
  const page = await context.newPage()
  page.label = label
  page.allow = []
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => console.error(`CSPVIOLATION ${e.violatedDirective} blocked=${e.blockedURI} at ${e.sourceFile}:${e.lineNumber} sample=${e.sample}`))
  })
  page.on("console", (m) => {
    if (m.type() !== "error" && !/content security policy/i.test(m.text())) return
    const url = m.location().url ?? ""
    const i = page.allow.findIndex((a) => url.includes(a.path) && m.text().includes(String(a.status)))
    if (i >= 0) {
      tolerated.push(`[${label}] ${page.allow[i].status} ${page.allow[i].path}`)
      return void page.allow.splice(i, 1)
    }
    problems.push(`[${label}] console ${m.type()} on ${page.url()}: ${m.text()} (${url})`)
  })
  page.on("pageerror", (e) => problems.push(`[${label}] pageerror on ${page.url()}: ${e.stack ?? e.message}`))
  page.on("request", (r) => r.method() !== "GET" && requests.push({ label, method: r.method(), url: r.url(), body: r.postData() }))
  page.on("framenavigated", (f) => {
    if (f !== page.mainFrame()) return
    note(page)
  })
  return page
}

function note(page) {
  const theme = page.themeName ?? "?"
  const key = `${new URL(page.url()).pathname.replace(/[a-z]+_[A-Za-z0-9_-]{8,}/g, ":id")} [${theme}]`
  visited.set(key, (visited.get(key) ?? 0) + 1)
}

const expectFail = (page, path, status) => page.allow.push({ path, status })

async function step(name, fn) {
  process.stdout.write(`- ${name} ... `)
  try {
    const v = await fn()
    console.log("ok")
    return v
  } catch (e) {
    console.log("FAILED")
    for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${SHOTS}/FAIL-${p.label}.png` }).catch(() => {})
    throw e
  }
}

async function snap(page, name) {
  await page.screenshot({ path: `${SHOTS}/${String(++shot).padStart(2, "0")}-${page.label}-${name}.png` })
}

async function go(page, path, heading) {
  await page.goto(BASE + path)
  if (heading) await page.getByRole("heading", { name: heading, exact: true }).first().waitFor()
  note(page)
}

async function click(page, path, heading) {
  await page.locator(`a[href="${path}"]`).first().click()
  await page.getByRole("heading", { name: heading, exact: true }).first().waitFor()
  note(page)
}

const toast = (page, text) => page.locator("li[data-swipe-direction]", { hasText: text }).first().waitFor()
const dialog = (page) => page.getByRole("dialog").or(page.getByRole("alertdialog")).last()
const confirm = async (page, title, button, typed) => {
  const d = page.getByRole("alertdialog")
  await d.getByText(title, { exact: false }).first().waitFor()
  if (typed) await d.getByLabel(/to confirm/).fill(typed)
  await d.getByRole("button", { name: button, exact: true }).click()
  await d.waitFor({ state: "hidden" })
}

async function login(page, username, password) {
  await page.getByLabel("Username").fill(username)
  await page.getByLabel("Password").fill(password)
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
}

async function logoutViaMenu(page, username) {
  await page.getByRole("button", { name: new RegExp(`^${username.slice(0, 2).toUpperCase()}`) }).or(page.locator("[data-sidebar=menu-button]", { hasText: username })).last().click()
  await page.getByRole("menuitem", { name: "Sign out" }).click()
  await page.waitForURL(`${BASE}/login`)
  await page.getByLabel("Username").waitFor()
}

async function virtualAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("WebAuthn.enable")
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  })
  return { cdp, authenticatorId }
}

async function createInvite(page, role) {
  await go(page, "/settings/admin/invites", "Invites")
  await page.getByRole("button", { name: "New invite" }).click()
  if (role) await dialog(page).getByLabel(role).check()
  await dialog(page).getByRole("button", { name: "Create invite" }).click()
  await page.getByRole("heading", { name: "Invite code created" }).waitFor()
  const code = (await dialog(page).locator("code").first().innerText()).trim()
  await snap(page, "invite-reveal")
  await dialog(page).getByRole("button", { name: "Done" }).click()
  await page.getByRole("heading", { name: "Invite code created" }).waitFor({ state: "hidden" })
  if ((await page.content()).includes(code)) throw new Error("invite code still present in the page after closing the dialog")
  return code
}

async function tour(page, theme, wid) {
  page.themeName = theme
  const paths = [
    [`/w/${wid}`, null],
    [`/w/${wid}/files`, "Files"],
    [`/w/${wid}/files?tab=uploads`, "Files"],
    ["/inbox", "Inbox"],
    ["/settings/profile", "Profile"],
    ["/settings/security", "Security"],
    ["/settings/notifications", "Notifications"],
    ["/settings/appearance", "Appearance"],
    ["/settings/credentials", "Credentials"],
    ["/settings/mcp", "Connectors"],
    ["/settings/workspaces", "Workspaces"],
    [`/settings/workspace/${wid}/general`, "General"],
    [`/settings/workspace/${wid}/resources`, "Data & access"],
    [`/settings/workspace/${wid}/safety`, "Safety & approvals"],
    [`/settings/workspace/${wid}/budgets`, "Budgets & limits"],
    [`/settings/workspace/${wid}/notifications`, "Notifications"],
    [`/settings/workspace/${wid}/members`, "Members"],
    [`/settings/workspace/${wid}/danger`, "Delete workspace"],
    ["/settings/admin/users", "Users"],
    ["/settings/admin/invites", "Invites"],
    ["/settings/admin/groups", "Groups"],
    ["/settings/admin/workspaces", "Workspaces"],
    ["/settings/admin/integrations", "Integrations"],
    ["/settings/admin/dofs", "Data sources"],
    ["/settings/admin/triggers", "Chat triggers"],
    ["/settings/admin/credentials", "Credentials"],
    ["/settings/admin/mcp", "Connectors"],
  ]
  for (const [path, heading] of paths) {
    await go(page, path, heading)
    await page.waitForTimeout(150)
    await snap(page, `${theme}${path.replace(/[a-z]+_[A-Za-z0-9_-]{8,}/g, "id").replaceAll("/", "_")}`)
  }
  const dark = await page.evaluate(() => document.documentElement.classList.contains("dark"))
  if (dark !== (theme === "dark")) throw new Error(`expected ${theme} theme, html.dark=${dark}`)
}

let failed = null
try {
  const A = await open("admin", "light")
  A.themeName = "light"

  await step("login page explains hortus init before first run", async () => {
    expectFail(A, "/api/snapshot", 401)
    await go(A, "/login", "Sign in to hortus")
    await A.getByText("hortus isn't set up yet").waitFor()
    await A.getByText("hortus init").waitFor()
    if (await A.getByLabel("Username").count()) throw new Error("login form shown before init")
    await snap(A, "uninitialized")
  })

  await step("hortus init, then Check again shows the form", async () => {
    execFileSync("node", ["src/cli/main.ts", "init", "-u", "admin"], { cwd: ROOT, env, input: `${ADMIN_PW}\n` })
    await A.getByRole("button", { name: "Check again" }).click()
    await A.getByLabel("Username").waitFor()
  })

  await step("wrong password shows the server error inline", async () => {
    expectFail(A, "/api/auth/login", 401)
    await login(A, "admin", "wrong wrong wrong")
    const msg = await A.getByRole("alert").innerText()
    if (!msg.trim()) throw new Error("empty error")
    console.log(`\n    server said: ${msg}`)
    await snap(A, "login-error")
  })

  await step("admin signs in with password", async () => {
    await login(A, "admin", ADMIN_PW)
    await A.waitForURL(`${BASE}/settings/workspaces`)
    await A.getByRole("heading", { name: "Workspaces", exact: true }).waitFor()
    note(A)
  })

  await step("create group", async () => {
    await go(A, "/settings/admin/groups", "Groups")
    await A.getByRole("button", { name: "New group" }).click()
    await dialog(A).getByLabel("Group name").fill("platform")
    await dialog(A).getByRole("button", { name: "Create group" }).click()
    await toast(A, "Group created")
    await A.getByRole("region", { name: "Group platform" }).waitFor()
    await A.getByRole("button", { name: "New group" }).click()
    await dialog(A).getByLabel("Group name").fill("platform")
    expectFail(A, "/api/groups", 409)
    await dialog(A).getByRole("button", { name: "Create group" }).click()
    const err = await dialog(A).getByRole("alert").or(dialog(A).locator(".text-destructive")).first().innerText()
    console.log(`\n    duplicate group -> ${err}`)
    await dialog(A).getByRole("button", { name: "Cancel" }).click()
  })

  const code = await step("create invite (code shown once)", () => createInvite(A))

  const B = await open("alice", "dark")
  B.themeName = "dark"
  await step("enroll second user with password in a fresh context", async () => {
    expectFail(B, "/api/snapshot", 401)
    await go(B, `/enroll?code=${encodeURIComponent(code)}`, "Create your account")
    if ((await B.getByLabel("Invite code").inputValue()) !== code) throw new Error("code not prefilled")
    await B.getByLabel("Username").fill("alice")
    await B.getByLabel("Password", { exact: true }).fill("alice password one")
    await B.getByLabel("Confirm password").fill("different password")
    await B.getByRole("button", { name: "Create account" }).click()
    await B.getByText("The two passwords don't match.").waitFor()
    await B.getByLabel("Confirm password").fill("alice password one")
    await B.getByLabel("Invite code").fill("not-a-real-code")
    expectFail(B, "/api/auth/enroll", 400)
    await B.getByRole("button", { name: "Create account" }).click()
    const err = await B.getByRole("alert").innerText()
    console.log(`\n    bad code -> ${err}`)
    await B.getByLabel("Invite code").fill(code)
    await B.getByRole("button", { name: "Create account" }).click()
    await B.waitForURL(`${BASE}/settings/workspaces`)
    await B.getByRole("heading", { name: "Workspaces", exact: true }).waitFor()
    note(B)
    if (!(await B.evaluate(() => document.documentElement.classList.contains("dark")))) throw new Error("dark colour scheme not applied")
    await snap(B, "enrolled")
  })

  await step("admin sees the new user live and adds her to the group (confirmation)", async () => {
    const region = A.getByRole("region", { name: "Group platform" })
    await go(A, "/settings/admin/groups", "Groups")
    await region.getByLabel("User to add to platform").selectOption({ label: "alice" })
    await region.getByRole("button", { name: "Add member" }).click()
    await A.getByRole("alertdialog").getByText("Add alice to platform?").waitFor()
    await snap(A, "add-member-confirm")
    await confirm(A, "Add alice to platform?", "Add member")
    await toast(A, "alice added to platform")
    await region.getByLabel("alice is an admin of platform").click()
    await toast(A, "alice is now an admin of platform")
  })

  const gwid = await step("admin creates a group workspace; alice sees it live", async () => {
    await go(A, "/settings/admin/workspaces", "Workspaces")
    await A.getByRole("button", { name: "New workspace" }).click()
    await dialog(A).getByLabel("Name").fill("platform-api")
    await dialog(A).getByRole("button", { name: "Create workspace" }).click()
    await dialog(A).getByText("Choose the owning group.").waitFor()
    await dialog(A).getByLabel("Group", { exact: true }).selectOption({ label: "platform" })
    await dialog(A).getByRole("button", { name: "Create workspace" }).click()
    await toast(A, "Workspace “platform-api” created")
    await B.getByRole("link", { name: "platform-api" }).first().waitFor()
    await B.getByRole("link", { name: "platform-api" }).first().click()
    await B.waitForURL(/\/w\//)
    await B.getByRole("heading", { name: "platform-api" }).first().waitFor()
    note(B)
    await snap(B, "overview")
    return new URL(B.url()).pathname.split("/")[2]
  })

  await step("admin sets quota, ceiling and egress CIDRs", async () => {
    await A.getByRole("button", { name: "Actions for platform-api" }).click()
    await A.getByRole("menuitem", { name: "Quota, ceiling & network" }).click()
    await dialog(A).getByLabel("Disk quota (MB)").fill("2048")
    await dialog(A).getByLabel("Daily ceiling ($ per day)").fill("50")
    await dialog(A).getByLabel("IP range").fill("10.20.30.0/24")
    await dialog(A).getByLabel("Ports (optional, comma separated)").fill("443, 22")
    await dialog(A).getByRole("button", { name: /^Add/ }).click()
    await snap(A, "limits-dialog")
    await dialog(A).getByRole("button", { name: "Save" }).click()
    await toast(A, "Limits for “platform-api” updated")
    await A.getByText("Internal network", { exact: true }).waitFor()
    await A.getByText("2 GB", { exact: true }).waitFor()
  })

  const ws = `/settings/workspace/${gwid}`
  await step("group admin creates a team credential and connector", async () => {
    await go(B, `${ws}/shared`, "Group credentials & connectors")
    await B.getByRole("button", { name: "New credential" }).click()
    if (await dialog(B).getByText(/browser login/i).count()) throw new Error("storage_state kind offered in the create form")
    await dialog(B).getByLabel("Name", { exact: true }).fill("github-push")
    await dialog(B).getByLabel("Description").fill("Push + PR on acme/api")
    
    await dialog(B).getByLabel("Name 1").fill("GH_TOKEN")
    await dialog(B).getByLabel("Value for GH_TOKEN").fill("ghp_super_secret_value")
    await snap(B, "credential-dialog")
    await dialog(B).getByRole("button", { name: "Create credential" }).click()
    await toast(B, "Credential created")
    await B.getByText("github-push").first().waitFor()
    await B.getByRole("button", { name: "Add connector" }).or(B.getByRole("button", { name: "New connector" })).first().click()
    await dialog(B).getByLabel("Name", { exact: true }).fill("linear")
    await dialog(B).getByLabel("Server URL").fill("https://mcp.example.com/mcp")
    await dialog(B).getByLabel("Description").fill("Issues and projects")
    await dialog(B).getByRole("button", { name: "Add header" }).click()
    await dialog(B).getByLabel("Header 1").fill("Authorization")
    await dialog(B).getByLabel("Value for Authorization").fill("Bearer mcp_secret_value")
    await dialog(B).getByRole("button", { name: "Add connector" }).click()
    await toast(B, "Connector added")
    await B.getByRole("dialog").waitFor({ state: "hidden" })
    if ((await B.content()).includes("ghp_super_secret_value") || (await B.content()).includes("mcp_secret_value")) throw new Error("secret visible in page")
  })

  await step("editing a credential keeps the stored secret (value: null) and shows no fake value", async () => {
    await B.getByRole("button", { name: "Actions for github-push" }).click()
    await B.getByRole("menuitem", { name: "Edit" }).click()
    const value = dialog(B).getByLabel("Value for GH_TOKEN")
    if ((await value.inputValue()) !== "") throw new Error("secret input is not empty")
    console.log(`\n    placeholder: ${await value.getAttribute("placeholder")}`)
    await dialog(B).getByLabel("Description").fill("Push + PR on acme/api (edited)")
    await snap(B, "credential-edit")
    await dialog(B).getByRole("button", { name: "Save changes" }).click()
    await toast(B, "Credential updated")
    const put = requests.findLast((r) => r.method === "PUT" && r.url.includes("/api/credentials/"))
    const body = JSON.parse(put.body)
    if (body.env[0].value !== null) throw new Error(`untouched secret sent as ${JSON.stringify(body.env[0])}`)
    await B.getByText("Push + PR on acme/api (edited)").waitFor()
  })

  await step("enable credential + connector on the workspace", async () => {
    await click(B, `${ws}/resources`, "Data & access")
    await B.getByLabel("Use github-push on this workspace").click()
    await toast(B, "github-push turned on")
    await B.getByLabel("Use linear on this workspace").click()
    await toast(B, "linear turned on")
    await snap(B, "access")
    await go(B, `/w/${gwid}`)
    await B.getByText("github-push").first().waitFor()
    await B.getByText("linear").first().waitFor()
  })

  await step("budgets: valid change saves, over-ceiling change shows the server error", async () => {
    await go(B, `${ws}/budgets`, "Budgets & limits")
    await B.getByLabel("Daily budget").fill("5")
    await B.getByLabel("Daily budget").blur()
    await toast(B, "Saved")
    if (await B.getByLabel("Daily ceiling").isEnabled()) throw new Error("non-sysadmin can edit the ceiling")
    expectFail(B, `/api/workspaces/${gwid}`, 400)
    const budget = B.getByLabel("Daily budget")
    await budget.fill("500")
    await budget.press("Enter")
    await B.locator('#b-daily[aria-invalid="true"]').waitFor()
    console.log(`\n    over ceiling -> ${await B.locator(`[id="${await budget.getAttribute("aria-describedby")}"]`).innerText()}`)
    if ((await budget.inputValue()) !== "500") throw new Error("rejected value was not kept in the field")
    if (!(await budget.evaluate((el) => el === document.activeElement))) throw new Error("focus left the field after Enter")
    await snap(B, "budget-error")
    await budget.press("Escape")
    if ((await budget.inputValue()) !== "5" || (await budget.getAttribute("aria-invalid")) === "true") throw new Error("Escape did not restore the saved value")
    await B.getByLabel("Budget per session").fill("2")
    await B.getByLabel("Budget per session").blur()
    await toast(B, "Saved")
    await B.getByLabel("Max turns per session").fill("40")
    await B.getByLabel("Max turns per session").blur()
  })

  await step("safety settings", async () => {
    await click(B, `${ws}/safety`, "Safety & approvals")
    await B.getByLabel("Any workspace member").click()
    await toast(B, "Approval policy updated")
    await B.getByLabel("Always check Execution sessions").click()
    await B.getByText("Always on").waitFor()
    await snap(B, "safety")
  })

  await step("rename workspace; admin sees it live", async () => {
    await click(B, `${ws}/general`, "General")
    await B.getByLabel("Name").fill("platform-core")
    await B.getByLabel("Name").press("Enter")
    await toast(B, "Saved")
    await A.getByRole("link", { name: "platform-core" }).waitFor()
    await click(B, `${ws}/members`, "Members")
    await B.getByText("alice").first().waitFor()
    await click(B, `${ws}/danger`, "Delete workspace")
    if (await B.getByRole("button", { name: "Delete workspace" }).isEnabled()) throw new Error("group admin can delete a group workspace")
  })

  await step("admin creates a global credential with an access list; workspace becomes invalid when the list stops covering it", async () => {
    await go(A, "/settings/admin/credentials", "Credentials")
    await A.getByRole("button", { name: "New credential" }).click()
    await dialog(A).getByLabel("Name", { exact: true }).fill("aws-dev")
    await dialog(A).getByLabel("Name 1").fill("AWS_REGION")
    await dialog(A).getByLabel("Treat AWS_REGION as secret").click()
    await dialog(A).getByLabel("Value for AWS_REGION").fill("eu-west-1")
    await dialog(A).getByRole("button", { name: "Add people or groups" }).click()
    await A.getByRole("dialog").last().locator("label", { hasText: "platform" }).click()
    await snap(A, "acl-popover")
    await A.keyboard.press("Escape")
    await dialog(A).getByRole("button", { name: "Create credential" }).click()
    await toast(A, "Credential created")
    await A.getByText("AWS_REGION (not secret)").waitFor()

    await go(B, `${ws}/resources`, "Data & access")
    await B.getByLabel("Use aws-dev on this workspace").click()
    await toast(B, "aws-dev turned on")

    await A.getByRole("button", { name: "Actions for aws-dev" }).click()
    await A.getByRole("menuitem", { name: "Edit" }).click()
    await dialog(A).getByRole("button", { name: "Remove platform" }).click()
    await dialog(A).getByRole("button", { name: "Add people or groups" }).click()
    await A.getByRole("dialog").last().locator("label", { hasText: "admin" }).click()
    await A.keyboard.press("Escape")
    await dialog(A).getByRole("button", { name: "Save changes" }).click()
    await toast(A, "Credential updated")

    await B.getByText("Needs setup — sessions and scheduled runs are blocked until this is fixed").waitFor()
    await snap(B, "needs-setup-access")
    await go(B, `/w/${gwid}`)
    await B.getByText("Needs setup — sessions and scheduled runs are blocked until this is fixed").waitFor()
    await snap(B, "needs-setup-overview")
    await B.getByRole("link", { name: "Review" }).click()
    await B.getByLabel("Use aws-dev on this workspace").click()
    await toast(B, "aws-dev turned off")
    await B.getByText("Needs setup — sessions and scheduled runs are blocked until this is fixed").waitFor({ state: "hidden" })
    await B.getByLabel("Use aws-dev on this workspace").waitFor({ state: "hidden" })
  })

  await step("alice: personal workspace, credential, connector, enable, delete", async () => {
    await go(B, "/settings/workspaces", "Workspaces")
    await B.getByRole("button", { name: "New workspace" }).click()
    await dialog(B).getByLabel(/name/i).fill("scratch")
    await dialog(B).getByRole("button", { name: "Create workspace" }).click()
    await B.waitForURL(/\/w\//)
    await B.getByRole("heading", { name: "scratch" }).first().waitFor()
    note(B)
    const pwid = new URL(B.url()).pathname.split("/")[2]
    await go(B, "/settings/credentials", "Credentials")
    await B.getByRole("button", { name: "New credential" }).click()
    await dialog(B).getByLabel("Name", { exact: true }).fill("bad name!")
    await dialog(B).getByLabel("Name 1").fill("TOKEN")
    await dialog(B).getByLabel("Value for TOKEN").fill("personal-secret")
    expectFail(B, "/api/credentials", 400)
    await dialog(B).getByRole("button", { name: "Create credential" }).click()
    const err = await dialog(B).getByText("Could not save").locator("..").innerText()
    console.log(`\n    invalid name -> ${err.replace(/\n/g, " ")}`)
    await dialog(B).getByLabel("Name", { exact: true }).fill("my-token")
    await dialog(B).getByRole("button", { name: "Create credential" }).click()
    await toast(B, "Credential created")
    await click(B, "/settings/mcp", "Connectors")
    await B.getByRole("button", { name: /connector/i }).first().click()
    await dialog(B).getByLabel("Name", { exact: true }).fill("docs")
    await dialog(B).getByLabel("Server URL").fill("https://docs.example.com/mcp")
    await dialog(B).getByRole("button", { name: "Add connector" }).click()
    await toast(B, "Connector added")
    await go(B, `/settings/workspace/${pwid}/resources`, "Data & access")
    await B.getByLabel("Use my-token on this workspace").click()
    await toast(B, "my-token turned on")
    await B.getByLabel("Use docs on this workspace").click()
    await toast(B, "docs turned on")
    if (await B.getByLabel("Use github-push on this workspace").count()) throw new Error("group credential offered on a personal workspace")
    await go(B, "/settings/credentials", "Credentials")
    await B.getByRole("button", { name: "Actions for my-token" }).click()
    await B.getByRole("menuitem", { name: "Delete" }).click()
    await confirm(B, "Delete credential “my-token”?", "Delete credential")
    await toast(B, "Credential deleted")
    await go(B, `/settings/workspace/${pwid}/danger`, "Delete workspace")
    await B.getByRole("button", { name: "Delete workspace" }).click()
    const d = B.getByRole("alertdialog")
    if (await d.getByRole("button", { name: "Delete workspace" }).isEnabled()) throw new Error("delete enabled before typing the name")
    await confirm(B, "Delete workspace “scratch”?", "Delete workspace", "scratch")
    await toast(B, "Workspace “scratch” deleted")
    await B.waitForURL(/\/w\//)
    note(B)
  })

  await step("passkey: add with a virtual authenticator, rename, sign out, sign in with it", async () => {
    await virtualAuthenticator(A)
    await go(A, "/settings/security", "Security")
    await A.getByRole("button", { name: "Add passkey" }).click()
    await dialog(A).getByLabel("Name").fill("Virtual key")
    await dialog(A).getByRole("button", { name: "Continue" }).click()
    await toast(A, "Passkey added")
    await A.getByText("Virtual key").first().waitFor()
    await A.getByRole("button", { name: "Rename Virtual key" }).click()
    await dialog(A).getByLabel("Name").fill("Laptop key")
    await dialog(A).getByRole("button", { name: "Rename" }).click()
    await toast(A, "Passkey renamed")
    await snap(A, "security")
    await logoutViaMenu(A, "admin")
    note(A)
    await A.getByRole("button", { name: "Sign in with a passkey" }).click()
    await A.waitForURL((u) => !u.pathname.startsWith("/login"))
    note(A)
    await go(A, "/settings/security", "Security")
    await A.getByText(/last used/).waitFor()
  })

  await step("password: wrong current rejected, change, remove with the current password, set again", async () => {
    await A.getByRole("button", { name: "Change password" }).click()
    await dialog(A).getByLabel("Current password").fill("not the password")
    await dialog(A).getByLabel("New password", { exact: true }).fill("a brand new password")
    await dialog(A).getByLabel("Confirm new password").fill("a brand new password")
    expectFail(A, "/api/me/password", 403)
    await dialog(A).getByRole("button", { name: "Change password" }).click()
    await dialog(A).getByText("Your current password is incorrect.").waitFor()
    await snap(A, "password-error")
    await dialog(A).getByLabel("Current password").fill(ADMIN_PW)
    await dialog(A).getByRole("button", { name: "Change password" }).click()
    await toast(A, "Password changed")
    await A.getByRole("button", { name: "Remove password", exact: true }).click()
    if (await dialog(A).getByRole("button", { name: "Remove password" }).isEnabled()) throw new Error("password can be removed without the current password")
    await dialog(A).getByLabel("Current password").fill("not the password")
    expectFail(A, "/api/me/password", 403)
    await dialog(A).getByRole("button", { name: "Remove password" }).click()
    await dialog(A).getByText("Your current password is incorrect.").waitFor()
    await dialog(A).getByLabel("Current password").fill("a brand new password")
    await dialog(A).getByRole("button", { name: "Remove password" }).click()
    await toast(A, "Password removed")
    if (JSON.parse(requests.findLast((r) => r.method === "DELETE" && r.url.endsWith("/api/me/password")).body).current !== "a brand new password") throw new Error("current password not sent")
    await A.getByText("No password").waitFor()
    await A.getByRole("button", { name: "Set password" }).click()
    if (await dialog(A).getByLabel("Current password").count()) throw new Error("current password asked when none is set")
    await dialog(A).getByLabel("New password", { exact: true }).fill(ADMIN_PW)
    await dialog(A).getByLabel("Confirm new password").fill(ADMIN_PW)
    await dialog(A).getByRole("button", { name: "Set password" }).click()
    await toast(A, "Password set")
  })

  const C = await open("bob", "light")
  C.themeName = "light"
  await step("enroll a third user with a passkey (virtual authenticator) and sign in again with it", async () => {
    const code2 = await createInvite(A)
    await virtualAuthenticator(C)
    expectFail(C, "/api/snapshot", 401)
    await go(C, "/enroll", "Create your account")
    await C.getByLabel("Invite code").fill(code2)
    await C.getByLabel("Username").fill("bob")
    await C.getByRole("radio", { name: "Passkey" }).click()
    await snap(C, "enroll-passkey")
    await C.getByRole("button", { name: "Create account" }).click()
    await C.waitForURL(`${BASE}/settings/workspaces`)
    note(C)
    await go(C, "/settings/security", "Security")
    await C.getByText("No password").waitFor()
    if (await C.getByRole("button", { name: /^Remove/ }).isEnabled()) throw new Error("the only sign-in method can be removed")
    await C.getByText("This passkey is your only way to sign in").waitFor()
    await logoutViaMenu(C, "bob")
    await C.getByRole("button", { name: "Sign in with a passkey" }).click()
    await C.waitForURL((u) => !u.pathname.startsWith("/login"))
    note(C)
  })

  await step("passkey prompt cancelled -> visible error, no JS error", async () => {
    const D = await open("nokey", "light")
    D.themeName = "light"
    const { cdp, authenticatorId } = await virtualAuthenticator(D)
    await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false })
    expectFail(D, "/api/snapshot", 401)
    await go(D, "/login", "Sign in to hortus")
    await D.getByRole("button", { name: "Sign in with a passkey" }).click()
    const msg = await D.getByRole("alert").innerText({ timeout: 15000 })
    console.log(`\n    no usable passkey -> ${msg}`)
    await D.context().close()
  })

  await step("console sessions: second browser listed, revoked, and kicked out live", async () => {
    const D = await open("admin2", "dark")
    D.themeName = "dark"
    expectFail(D, "/api/snapshot", 401)
    await go(D, "/login", "Sign in to hortus")
    await login(D, "admin", ADMIN_PW)
    await D.waitForURL((u) => !u.pathname.startsWith("/login"))
    note(D)
    await go(A, "/settings/security", "Security")
    const rows = A.locator("li", { has: A.getByRole("button", { name: "Sign out", exact: true }) })
    await rows.first().waitFor()
    await snap(A, "sessions")
    expectFail(D, "/api/snapshot", 401)
    expectFail(D, "/api/events", 401)
    await rows.first().getByRole("button", { name: "Sign out", exact: true }).click()
    await toast(A, "Signed out")
    await D.waitForURL(`${BASE}/login`, { timeout: 15000 })
    await D.getByLabel("Username").waitFor()
    note(D)
    D.allow = []
    await D.context().close()
  })

  await step("users: linked accounts, role change, reset password (shown once), disable/enable", async () => {
    await go(A, "/settings/admin/users", "Users")
    await A.getByRole("button", { name: "Actions for alice" }).click()
    await A.getByRole("menuitem", { name: "Linked chat accounts" }).click()
    await dialog(A).getByLabel("Slack member ID").fill("U02ABCDEF")
    await dialog(A).getByLabel("GitHub username").fill("alice-gh")
    await dialog(A).getByRole("button", { name: "Save" }).click()
    await toast(A, "Linked accounts updated")
    await A.getByText(/linked: Slack, GitHub/).waitFor()

    await A.getByRole("button", { name: "Actions for bob" }).click()
    await A.getByRole("menuitem", { name: "Make System Admin" }).click()
    await confirm(A, "Make bob a System Admin?", "Make System Admin")
    await toast(A, "Role updated")
    await A.getByRole("button", { name: "Actions for bob" }).click()
    await A.getByRole("menuitem", { name: "Remove System Admin role" }).click()
    await confirm(A, "Remove bob's System Admin role?", "Remove role")
    await toast(A, "Role updated")

    expectFail(B, "/api/snapshot", 401)
    expectFail(B, "/api/events", 401)
    await A.getByRole("button", { name: "Actions for alice" }).click()
    await A.getByRole("menuitem", { name: "Reset password" }).click()
    await confirm(A, "Reset password for alice?", "Reset password")
    await A.getByRole("heading", { name: "Temporary password" }).waitFor()
    const temp = (await dialog(A).locator("code").first().innerText()).trim()
    await snap(A, "reset-reveal")
    await dialog(A).getByRole("button", { name: "Done" }).click()
    await A.getByRole("dialog").waitFor({ state: "hidden" })
    if ((await A.content()).includes(temp)) throw new Error("temporary password still in the page")
    await B.waitForURL(`${BASE}/login`, { timeout: 15000 })
    note(B)
    B.allow = []
    await login(B, "alice", temp)
    await B.waitForURL((u) => !u.pathname.startsWith("/login"))
    note(B)

    expectFail(C, "/api/snapshot", 401)
    expectFail(C, "/api/events", 401)
    await A.getByRole("button", { name: "Actions for bob" }).click()
    await A.getByRole("menuitem", { name: "Disable user" }).click()
    await confirm(A, "Disable bob?", "Disable user")
    await toast(A, "bob disabled")
    await C.waitForURL(`${BASE}/login`, { timeout: 15000 })
    note(C)
    C.allow = []
    await A.getByRole("button", { name: "Actions for bob" }).click()
    await A.getByRole("menuitem", { name: "Enable user" }).click()
    await toast(A, "bob enabled")
    await A.getByRole("button", { name: "Actions for alice" }).click()
    await A.waitForTimeout(300)
    await snap(A, "users")
    await A.keyboard.press("Escape")
  })

  const awid = await step("admin personal workspace via the sidebar switcher + command palette", async () => {
    await go(A, "/settings/profile", "Profile")
    await A.keyboard.press("Control+k")
    await A.getByPlaceholder("Search sessions, workspaces, settings…").fill("new")
    await snap(A, "palette")
    await A.keyboard.press("Escape")
    await go(A, "/settings/workspaces", "Workspaces")
    await A.getByRole("button", { name: "New workspace" }).click()
    await dialog(A).getByLabel(/name/i).fill("admin-notes")
    await dialog(A).getByRole("button", { name: "Create workspace" }).click()
    await A.waitForURL(/\/w\//)
    note(A)
    return new URL(A.url()).pathname.split("/")[2]
  })

  await step("tour every page: light", () => tour(A, "light", awid))

  await step("switch to dark in Appearance and tour again", async () => {
    await go(A, "/settings/appearance", "Appearance")
    await A.getByLabel("Dark").check()
    await A.waitForFunction(() => document.documentElement.classList.contains("dark"))
    await tour(A, "dark", awid)
  })

  await step("menus, shortcuts dialog, tooltips, mobile sheet + section picker (dark)", async () => {
    await go(A, `/w/${awid}`)
    await A.locator("[data-sidebar=menu-button]", { hasText: "admin-notes" }).first().click()
    await A.getByRole("menu").waitFor()
    await snap(A, "switcher")
    await A.keyboard.press("Escape")
    await A.locator("[data-sidebar=menu-button]", { hasText: "System Admin" }).click()
    await A.getByRole("menuitem", { name: "Theme" }).hover()
    await A.getByRole("menuitemradio", { name: "Light" }).waitFor()
    await snap(A, "user-menu")
    await A.getByRole("menuitemradio", { name: "Light" }).click()
    await A.getByRole("menu").first().waitFor({ state: "hidden" })
    await A.waitForFunction(() => !document.documentElement.classList.contains("dark"))
    await A.locator("[data-sidebar=menu-button]", { hasText: "System Admin" }).click()
    await A.getByRole("menuitem", { name: "Theme" }).hover()
    await A.getByRole("menuitemradio", { name: "Dark" }).click()
    await A.getByRole("menu").first().waitFor({ state: "hidden" })
    await A.waitForFunction(() => document.documentElement.classList.contains("dark"))
    await A.locator("[data-sidebar=menu-button]", { hasText: "System Admin" }).click()
    await A.getByRole("menuitem", { name: "Keyboard shortcuts" }).click()
    await A.getByRole("heading", { name: "Keyboard shortcuts" }).waitFor()
    await A.keyboard.press("Escape")
    await A.getByRole("button", { name: "Toggle sidebar" }).first().click()
    await A.locator("[data-sidebar=menu-button]").nth(1).hover()
    await A.waitForTimeout(600)
    await snap(A, "collapsed-tooltip")
    await A.getByRole("button", { name: "Toggle sidebar" }).first().click()
    await A.setViewportSize({ width: 390, height: 800 })
    await go(A, `/settings/workspace/${awid}/budgets`, "Budgets & limits")
    await A.getByLabel("Settings section").selectOption({ label: "Security" })
    await A.getByRole("heading", { name: "Security", exact: true }).waitFor()
    note(A)
    await snap(A, "mobile-settings")
    await A.getByRole("button", { name: "Toggle sidebar" }).first().click()
    await A.getByRole("dialog").waitFor()
    await snap(A, "mobile-sheet")
    await A.keyboard.press("Escape")
    await A.setViewportSize({ width: 1360, height: 900 })
  })

  await step("group delete shows blockers; clean up; delete group; delete workspace", async () => {
    await go(A, "/settings/admin/groups", "Groups")
    await A.getByRole("button", { name: "Actions for group platform" }).click()
    await A.getByRole("menuitem", { name: "Delete group" }).click()
    const d = A.getByRole("dialog")
    await d.getByText("“platform” can't be deleted yet").waitFor()
    for (const t of ["Workspace “platform-core”", "Credential “github-push”", "Connector “linear”"]) await d.getByText(t).waitFor()
    if ((await d.getByRole("button").count()) !== 1) throw new Error("the blockers dialog should have a single close button")
    if (requests.some((r) => r.method === "DELETE" && /\/api\/groups\/[^/]+$/.test(r.url))) throw new Error("the group delete was sent although it is blocked")
    await A.waitForTimeout(400)
    await snap(A, "group-blockers")
    await d.getByRole("button", { name: "Close" }).click()
    await d.waitFor({ state: "hidden" })

    await A.getByRole("region", { name: "Group platform" }).getByLabel("alice is an admin of platform").click()
    await confirm(A, "Remove alice as an admin of platform?", "Remove admin rights")
    await toast(A, "alice is no longer an admin of platform")
    await A.getByText("No active group admin").waitFor()
    await A.getByRole("button", { name: "Remove alice from platform" }).click()
    await confirm(A, "Remove alice from platform?", "Remove member")
    await toast(A, "Member removed")

    await go(A, "/settings/admin/workspaces", "Workspaces")
    await A.getByRole("button", { name: "Actions for platform-core" }).click()
    await A.getByRole("menuitem", { name: "Delete workspace" }).click()
    await confirm(A, "Delete workspace “platform-core”?", "Delete workspace", "platform-core")
    await toast(A, "Workspace “platform-core” deleted")
    await go(A, "/settings/admin/credentials", "Credentials")
    await A.getByRole("button", { name: "Actions for github-push" }).click()
    await A.getByRole("menuitem", { name: "Delete" }).click()
    await confirm(A, "Delete credential “github-push”?", "Delete credential")
    await toast(A, "Credential deleted")
    await go(A, "/settings/admin/mcp", "Connectors")
    await A.getByRole("button", { name: "Actions for linear" }).click()
    await A.getByRole("menuitem", { name: "Delete" }).click()
    await confirm(A, "Delete connector “linear”?", /Delete/)
    await toast(A, "Connector deleted")
    await go(A, "/settings/admin/groups", "Groups")
    await A.getByRole("button", { name: "Actions for group platform" }).click()
    await A.getByRole("menuitem", { name: "Rename" }).click()
    await dialog(A).getByLabel("Group name").fill("platform-team")
    await dialog(A).getByRole("button", { name: "Rename" }).click()
    await toast(A, "Group renamed")
    await A.getByRole("button", { name: "Actions for group platform-team" }).click()
    await A.getByRole("menuitem", { name: "Delete group" }).click()
    await confirm(A, "Delete group “platform-team”?", "Delete group")
    await toast(A, "Group deleted")
    await A.getByText("No groups yet").waitFor()
  })

  await step("an existing storage_state credential renders, edits without the blob, and can be deleted", async () => {
    await go(A, "/settings/admin/credentials", "Credentials")
    const made = await A.evaluate(async () => {
      const r = await fetch("/api/credentials", {
        method: "POST",
        headers: { "X-Hortus": "1", "Content-Type": "application/json" },
        body: JSON.stringify({
          scope: "global",
          kind: "storage_state",
          name: "grafana-login",
          description: "Grafana session",
          confidentiality: "PUBLIC",
          acl: [],
          targetDomains: ["grafana.acme.dev"],
          storageState: { cookies: [{ name: "sid", value: "cookie-secret-value", domain: "grafana.acme.dev", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }], origins: [] },
        }),
      })
      return { status: r.status, body: await r.text() }
    })
    if (made.status !== 200 && made.status !== 201) throw new Error(`could not seed storage_state credential: ${JSON.stringify(made)}`)
    await A.getByText("grafana-login").first().waitFor()
    await A.getByText("Browser login").first().waitFor()
    await A.getByText(/grafana\.acme\.dev \(1 cookie\)/).first().waitFor()
    await A.getByRole("button", { name: "Actions for grafana-login" }).click()
    await A.getByRole("menuitem", { name: "Edit" }).click()
    await dialog(A).getByLabel("Description").fill("Grafana session (edited)")
    await A.waitForTimeout(200)
    await snap(A, "storage-state-edit")
    await dialog(A).getByRole("button", { name: "Save changes" }).click()
    await toast(A, "Credential updated")
    const put = JSON.parse(requests.findLast((r) => r.method === "PUT" && r.url.includes("/api/credentials/")).body)
    if ("storageState" in put) throw new Error("edit sent a storageState blob")
    await A.getByRole("dialog").waitFor({ state: "hidden" })
    if ((await A.content()).includes("cookie-secret-value")) throw new Error("cookie value visible")
    await A.getByText(/grafana\.acme\.dev \(1 cookie\)/).first().waitFor()
    await A.getByRole("button", { name: "Actions for grafana-login" }).click()
    await A.getByRole("menuitem", { name: "Delete" }).click()
    await confirm(A, "Delete credential “grafana-login”?", "Delete credential")
    await toast(A, "Credential deleted")
  })

  await step("revoke an invite", async () => {
    await createInvite(A, "System Admin")
    await A.getByRole("button", { name: "Revoke" }).first().click()
    await confirm(A, "Revoke the System Admin invite", "Revoke invite")
    await toast(A, "Invite revoked")
  })

  await step("detector sanity: an injected inline <style> and inline script are reported", async () => {
    const before = problems.length
    await A.evaluate(() => {
      const st = document.createElement("style")
      st.textContent = "body{outline:0}"
      document.head.appendChild(st)
      const sc = document.createElement("script")
      sc.textContent = "window.__inline = 1"
      document.head.appendChild(sc)
    })
    await A.waitForTimeout(300)
    const seen = problems.splice(before)
    if (!seen.some((p) => /style-src/.test(p)) || !seen.some((p) => /script-src/.test(p))) throw new Error(`detector missed violations: ${JSON.stringify(seen)}`)
    if (await A.evaluate(() => window.__inline)) throw new Error("inline script executed: CSP not enforced")
    console.log(`\n    detector caught ${seen.length} deliberate violations`)
  })

  await step("sign out (both remaining users)", async () => {
    await logoutViaMenu(A, "admin")
    note(A)
    await snap(A, "signed-out")
    await logoutViaMenu(B, "alice")
    note(B)
    expectFail(A, "/api/snapshot", 401)
    await go(A, "/settings/admin/users")
    await A.waitForURL(`${BASE}/login`)
    await A.getByLabel("Username").waitFor()
  })
} catch (e) {
  failed = e
} finally {
  await browser.close()
  daemon.kill("SIGTERM")
}

console.log("\nPages visited (path [theme] x count):")
for (const [k, v] of [...visited].sort()) console.log(`  ${k} x${v}`)
const counts = {}
for (const t of tolerated) counts[t] = (counts[t] ?? 0) + 1
console.log("\nExpected failed-request console entries that were tolerated:")
for (const [k, v] of Object.entries(counts)) console.log(`  ${k} x${v}`)
console.log(`\nConsole errors / page errors / CSP violations: ${problems.length}`)
for (const p of problems) console.log(`  ${p}`)
if (daemonLog.split("\n").length > 2) console.log(`\nDaemon log:\n${daemonLog}`)
if (failed) {
  console.error(`\nFLOW FAILED: ${failed.stack}`)
  process.exit(1)
}
process.exit(problems.length ? 2 : 0)
