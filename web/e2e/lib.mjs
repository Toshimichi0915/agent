import { chromium } from "playwright-core"
import { spawn, execFileSync } from "node:child_process"
import { rmSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import Database from "better-sqlite3"
import { startFakeModel } from "./fake-model.mjs"

export const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "")
export const ADMIN_PW = "correct horse battery"
export const USER_PW = "user password one"

export async function setup(name, port, { model = false, vm = false, config = {} } = {}) {
  const HOME = `${ROOT}/.tmp/e2e-${name}`
  const BASE = `http://localhost:${port}`
  const env = { ...process.env, HORTUS_HOME: HOME }
  rmSync(HOME, { recursive: true, force: true })
  mkdirSync(HOME, { recursive: true })
  writeFileSync(`${HOME}/hortusd.json`, JSON.stringify({ ...(vm ? { vm: { mem_mb: 1024, scratch_mb: 1024 } } : {}), ...config, console: { listen: `127.0.0.1:${port}`, base_url: BASE } }))
  if (vm) symlinkSync(`${ROOT}/.tmp/vmhome/images`, `${HOME}/images`)
  const fake = model ? await startFakeModel(port + 1) : null
  let daemon
  const startDaemon = async () => {
    daemon = spawn("node", ["src/daemon/main.ts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] })
    let log = ""
    daemon.stderr.on("data", (d) => (log += d))
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`daemon did not start:\n${log}`)), 15000)
      daemon.stdout.on("data", (d) => (log += d) && log.includes("listening") && (clearTimeout(t), res()))
    })
  }
  const stopDaemon = () =>
    new Promise((res) => {
      daemon.once("exit", res)
      daemon.kill("SIGTERM")
    })
  await startDaemon()
  execFileSync("node", ["src/cli/main.ts", "init", "-u", "admin"], { cwd: ROOT, env, input: `${ADMIN_PW}\n` })
  if (fake) execFileSync("node", ["src/cli/main.ts", "provider", "set", "anthropic", "--base-url", fake.url], { cwd: ROOT, env, input: "e2e-key\n" })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true })
  const errors = []
  const pages = []
  const ctx = {
    BASE,
    HOME,
    errors,
    model: fake,
    db(use) {
      const db = new Database(`${HOME}/db.sqlite`, { timeout: 5000 })
      try {
        return use(db)
      } finally {
        db.close()
      }
    },
    startDaemon,
    stopDaemon,
    async page(colorScheme = "light", viewport = { width: 1360, height: 900 }) {
      const context = await browser.newContext({ colorScheme, viewport })
      const page = await context.newPage()
      pages.push(page)
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
      page.on("console", (m) => /content security policy/i.test(m.text()) && errors.push(`CSP: ${m.text()}`))
      return page
    },
    async login(page, username, password) {
      await page.goto(`${BASE}/login`)
      await page.getByLabel("Username").fill(username)
      await page.getByLabel("Password").fill(password)
      await page.getByRole("button", { name: "Sign in", exact: true }).click()
      await page.waitForURL((u) => !u.pathname.startsWith("/login"))
    },
    async api(page, method, path, body) {
      return page.evaluate(
        async ([method, path, body]) => {
          const r = await fetch(path, { method, headers: { "X-Hortus": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
          return { status: r.status, body: await r.json().catch(() => null) }
        },
        [method, path, body],
      )
    },
    async addUser(adminPage, username, role = "member") {
      const inv = await ctx.api(adminPage, "POST", "/api/invites", { role, days: 7 })
      const p = await ctx.page()
      await p.goto(`${BASE}/login`)
      const r = await ctx.api(p, "POST", "/api/auth/enroll", { code: inv.body.code, username, password: USER_PW })
      if (r.status !== 200) throw new Error(`enroll failed ${JSON.stringify(r)}`)
      await p.context().close()
      const snap = await ctx.api(adminPage, "GET", "/api/snapshot")
      return snap.body.users.find((u) => u.username === username).id
    },
    async snap() {
      for (const [i, page] of pages.entries()) await page.screenshot({ path: `${HOME}/fail-${i}.png` }).catch(() => {})
    },
    async close() {
      await browser.close().catch(() => {})
      await stopDaemon()
      fake?.close()
    },
  }
  return ctx
}

export async function run(name, port, fn, options) {
  const ctx = await setup(name, port, options)
  let code = 0
  try {
    await fn(ctx)
    assert(ctx.errors.length === 0, `page errors / CSP violations:\n  ${ctx.errors.join("\n  ")}`)
    console.log(`PASS ${name}`)
  } catch (e) {
    console.error(`FAIL ${name}: ${e.stack ?? e.message}`)
    await ctx.snap()
    code = 1
  } finally {
    await ctx.close()
  }
  process.exit(code)
}

export function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}
