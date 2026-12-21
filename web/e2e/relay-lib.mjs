import { mkdirSync, readFileSync, writeFileSync } from "node:fs"

import { createFakeCa } from "../../test/fake-ca.ts"
import { startFakeRelay } from "../../test/fake-relay.ts"
import { APPS_DOMAIN, CONSOLE_HOST, EDGE_TARGETS, RELAY_TOKEN } from "./fake-internet.mjs"
import { assert, hortus, launch, NO_AUTHORITY, ROOT } from "./lib.mjs"

export const CONSOLE = `https://${CONSOLE_HOST}`

export const day = (days) => new Date(Date.now() + days * 86_400_000).toISOString()

const tooWide = () => {
  const boxes = [
    document.documentElement,
    ...document.querySelectorAll("#main, #main .overflow-y-auto, [role=dialog], [role=dialog] .overflow-y-auto, [role=alertdialog]"),
  ]
  return Math.max(...boxes.map((box) => box.scrollWidth - box.clientWidth))
}

const wholeDialog = () => {
  const hidden = [...document.querySelectorAll("[role=dialog], [role=dialog] .overflow-y-auto")].map((box) => box.scrollHeight - box.clientHeight)
  return 900 + Math.ceil(Math.max(0, ...hidden) / 0.92)
}

const contentHeight = () => {
  const boxes = [...document.querySelectorAll("#main, #main .overflow-y-auto")]
  return Math.max(900, ...boxes.map((box) => box.scrollHeight + 160))
}

export function screenshots(folder) {
  const shots = `${ROOT}/.tmp/${folder}`
  let count = 0
  return async (page, name) => {
    const size = page.viewportSize()
    const isDialog = (await page.getByRole("dialog").or(page.getByRole("alertdialog")).count()) > 0
    await page.setViewportSize({ width: 380, height: 900 })
    const overflow = await page.evaluate(tooWide)
    assert(overflow <= 0, `${name} is ${overflow} px too wide for a 380 px screen`)
    if (process.env.E2E_SHOTS) {
      mkdirSync(shots, { recursive: true })
      const number = String(++count).padStart(2, "0")
      for (const width of [1280, 380]) {
        await page.setViewportSize({ width, height: 900 })
        await page.waitForTimeout(150)
        const height = isDialog ? await page.evaluate(wholeDialog) : await page.evaluate(contentHeight)
        await page.setViewportSize({ width, height })
        for (const colorScheme of ["light", "dark"]) {
          await page.emulateMedia({ colorScheme })
          await page.waitForTimeout(150)
          await page.screenshot({ path: `${shots}/${number}-${name}-${colorScheme}-${width}.png` })
        }
      }
      await page.emulateMedia({ colorScheme: "light" })
    }
    await page.setViewportSize(size)
  }
}

export async function startRelay(t, policy) {
  const ca = await createFakeCa()
  const relay = await startFakeRelay(ca)
  relay.tokens = [RELAY_TOKEN]
  relay.enrollment = { instance_id: "demo", console_host: CONSOLE_HOST, web_base_domain: APPS_DOMAIN }
  Object.assign(relay.policy, { upgrade_url: "https://relay.test/plans", edge_dns_targets: EDGE_TARGETS, ...policy })
  writeFileSync(`${t.HOME}/relay-ca.pem`, relay.ca)
  const enroll = async () => {
    const output = await hortus(
      t.HOME,
      ["relay", "enroll", "--endpoint", relay.endpoint, "--ca", `${t.HOME}/relay-ca.pem`, "--token"],
      `${RELAY_TOKEN}\ny\ny\n`,
    )
    assert(output.includes("Restart hortusd to start using the relay."), `enrolling failed:\n${output}`)
  }
  return { ca, relay, enroll }
}

function pretending() {
  const ask = window.fetch
  window.fetch = async (...args) => {
    const response = await ask(...args)
    const what = sessionStorage.getItem("pretend")
    if (args[0] !== "/api/snapshot" || !what) return response
    const snapshot = await response.json()
    if (what === "only-relay") Object.assign(snapshot.ssh, { direct: null, relay: { ...snapshot.ssh.relay, privateAuthority: true } })
    if (what === "visit") snapshot.admin.relay.carriesThisVisit = true
    if (what === "running") {
      for (const box of snapshot.webSandboxes) Object.assign(box, { status: "running", stoppedReason: null })
      for (const site of snapshot.webSites) if (site.enabled) site.process = { state: "running", exitCode: null, since: new Date().toISOString() }
    }
    return Response.json(snapshot)
  }
}

export async function openDirectly(t, ca) {
  await t.stopDaemon()
  const config = `${t.HOME}/hortusd.json`
  const { key, cert } = await ca.issue(CONSOLE_HOST)
  writeFileSync(`${t.HOME}/console.key`, key)
  writeFileSync(`${t.HOME}/console.pem`, cert)
  const saved = JSON.parse(readFileSync(config, "utf8"))
  saved.ssh.public_host = "ssh.hortus.test:2222"
  saved.console.tls = { cert: `${t.HOME}/console.pem`, key: `${t.HOME}/console.key` }
  writeFileSync(config, JSON.stringify(saved))
  await t.startDaemon()
  const browser = await launch([`--host-resolver-rules=MAP ${CONSOLE_HOST}:443 ${saved.console.listen}`])
  const open = async (username, password) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } })
    await context.addInitScript(pretending)
    const page = await context.newPage()
    page.on("pageerror", (e) => t.errors.push(`pageerror: ${e.message}`))
    await page.goto(`${CONSOLE}/login`)
    await page.getByLabel("Username").fill(username)
    await page.getByLabel("Password").fill(password)
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    await page.waitForURL((u) => !u.pathname.startsWith("/login"))
    return page
  }
  const pages = () => browser.contexts().flatMap((context) => context.pages())
  const describe = async () => {
    for (const page of pages()) console.log(page.url(), await page.locator("body").ariaSnapshot())
  }
  return { cert, browser, open, describe }
}

export function giveCertificates(t, cert) {
  t.db((db) => {
    const insert = db.prepare(
      "INSERT OR REPLACE INTO relay_certificates (name, directory_url, encrypted_private_key, chain, not_before, not_after) VALUES (?, ?, ?, ?, ?, ?)",
    )
    for (const name of [CONSOLE_HOST, `*.${APPS_DOMAIN}`]) insert.run(name, NO_AUTHORITY, Buffer.from("sealed"), cert, day(-1), day(80))
  })
}
