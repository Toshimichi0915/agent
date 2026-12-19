import { spawn } from "node:child_process"
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { createServer } from "node:net"
import { text } from "node:stream/consumers"
import { fileURLToPath } from "node:url"
import Database from "better-sqlite3"

import { startFakeModel } from "./fake-model.mjs"

export const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "")
export const ADMIN_PW = "correct horse battery"
export const USER_PW = "user password one"
export const NO_AUTHORITY = "https://localhost:1/directory"

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer().on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

const E2E_MODEL_PRESETS = {
  default_model_preset: "default",
  model_presets: [
    {
      id: "default",
      name: "Default",
      models: {
        agent: { provider: "e2e", model: "e2e-agent", effort: "high", usd_per_mtok: { input: 1, output: 5 } },
        classifier_stage1: { provider: "e2e", model: "e2e-fast", reasoning: false, max_tokens: 8, usd_per_mtok: { input: 0.1, output: 0.5 } },
        classifier_stage2: { provider: "e2e", model: "e2e-agent", effort: "medium", usd_per_mtok: { input: 1, output: 5 } },
        pi_detector: { provider: "e2e", model: "e2e-fast", reasoning: false, usd_per_mtok: { input: 0.1, output: 0.5 } },
      },
    },
  ],
}

export async function hortusd(HOME, config = {}, extraEnv = {}) {
  const env = { ...process.env, HORTUS_HOME: HOME, HORTUS_MODEL_CATALOG_URL: "", ...extraEnv }
  let child
  let log = ""
  process.on("exit", () => child?.kill())
  process.once("SIGTERM", () => process.exit(143))
  const start = () =>
    new Promise((resolve, reject) => {
      child = spawn("node", ["src/daemon/main.ts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] })
      let out = ""
      const read = (d) => ((out += d), (log += d))
      const timer = setTimeout(() => reject(new Error(`hortusd did not start:\n${out}`)), 15000)
      child.stderr.on("data", read)
      child.stdout.on("data", (d) => {
        read(d)
        if (String(d).includes("listening")) resolve(clearTimeout(timer))
      })
      child.once("close", () => reject(new Error(`hortusd stopped:\n${out}`), clearTimeout(timer)))
    })
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      child.once("exit", resolve)
      child.kill("SIGTERM")
    })
  for (let attempt = 1; ; attempt++) {
    const port = await freePort()
    const SSH_PORT = await freePort()
    const BASE = `http://localhost:${port}`
    writeFileSync(
      `${HOME}/hortusd.json`,
      JSON.stringify({
        ...config,
        console: { listen: `127.0.0.1:${port}`, base_url: BASE },
        ssh: { listen: `127.0.0.1:${SSH_PORT}`, ...config.ssh },
        relay: { ...config.relay, acme: { directory_url: NO_AUTHORITY, ...config.relay?.acme } },
      }),
    )
    try {
      await start()
      return { BASE, SSH_PORT, env, start, stop, log: () => log }
    } catch (e) {
      if (attempt === 3 || !e.message.includes("EADDRINUSE")) throw e
    }
  }
}

const still = () => {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync("*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;backdrop-filter:none!important}")
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
}

export async function launch(args = []) {
  const { chromium } = await import("playwright-core")
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true, args })
  const newContext = browser.newContext.bind(browser)
  browser.newContext = async (options) => {
    const context = await newContext(options)
    if (!process.env.E2E_ANIMATIONS) await context.addInitScript(still)
    return context
  }
  return browser
}

export async function hortus(HOME, args, input = "") {
  const child = spawn("node", ["src/cli/main.ts", ...args], { cwd: ROOT, env: { ...process.env, HORTUS_HOME: HOME } })
  child.stdin.end(input)
  const exited = new Promise((resolve) => child.once("close", resolve))
  const output = (await Promise.all([text(child.stdout), text(child.stderr)])).join("\n")
  assert((await exited) === 0, `hortus ${args.join(" ")} failed:\n${output}`)
  return output
}

export async function setup(name, { model = false, vm = false, relay = false, config = {}, catalogUrl = "" } = {}) {
  const HOME = `${process.env.E2E_HOME_ROOT ?? `${ROOT}/.tmp`}/e2e-${name}`
  rmSync(HOME, { recursive: true, force: true })
  mkdirSync(HOME, { recursive: true })
  if (vm) symlinkSync(`${ROOT}/.tmp/vmhome/images`, `${HOME}/images`)
  const internet = relay ? await (await import("./fake-internet.mjs")).startFakeInternet(HOME) : null
  const launching = launch(internet?.browserArgs)
  const fake = model ? await startFakeModel() : null
  const presetSeed = (model || vm) && !config.model_presets && !config.models ? E2E_MODEL_PRESETS : {}
  const daemon = await hortusd(
    HOME,
    {
      ...presetSeed,
      data_source_search: { embedding: { auto_download: false } },
      ...(vm ? { vm: { mem_mb: 1024, scratch_mb: 1024 } } : {}),
      schedules: { tick_s: 1 },
      ...internet?.config,
      ...config,
    },
    { HORTUS_MODEL_CATALOG_URL: catalogUrl },
  )
  const cli = (path, body) =>
    new Promise((resolve, reject) => {
      const req = request({ socketPath: `${HOME}/run/cli.sock`, path, method: "POST" }, async (res) => {
        const answer = await text(res)
        if (res.statusCode === 200) resolve()
        else reject(new Error(`${path}: ${answer}`))
      })
      req.on("error", reject).end(JSON.stringify(body))
    })
  const setProvider = (baseUrl) => cli("/provider", { name: "e2e", api: "anthropic", apiKey: "e2e-key", baseUrl })
  await cli("/init", { username: "admin", password: ADMIN_PW })
  if (fake) await setProvider(fake.url)
  const browser = await launching
  if (internet) {
    await hortus(HOME, internet.enroll, internet.answers)
    await daemon.stop()
    await daemon.start()
    await internet.untilReachable(internet.consoleHost)
  }
  const { SSH_PORT } = daemon
  const errors = []
  const pages = []
  const ctx = {
    BASE: internet ? `https://${internet.consoleHost}` : daemon.BASE,
    SSH_PORT,
    HOME,
    errors,
    model: fake,
    internet,
    setProvider,
    db(use) {
      const db = new Database(`${HOME}/db.sqlite`, { timeout: 5000 })
      try {
        return use(db)
      } finally {
        db.close()
      }
    },
    startDaemon: daemon.start,
    stopDaemon: daemon.stop,
    async page(colorScheme = "light", viewport = { width: 1360, height: 900 }) {
      const context = await browser.newContext({ colorScheme, viewport })
      const page = await context.newPage()
      pages.push(page)
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
      page.on("console", (m) => /content security policy/i.test(m.text()) && errors.push(`CSP: ${m.text()}`))
      return page
    },
    async login(page, username, password) {
      await page.goto(`${ctx.BASE}/login`)
      await page.getByLabel("Username").fill(username)
      await page.getByLabel("Password").fill(password)
      await page.getByRole("button", { name: "Sign in", exact: true }).click()
      await page.waitForURL((u) => !u.pathname.startsWith("/login"))
    },
    async api(page, method, path, body) {
      return page.evaluate(
        async ([method, path, body]) => {
          const r = await fetch(path, {
            method,
            headers: { "X-Hortus": "1", "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          })
          return { status: r.status, body: await r.json().catch(() => null) }
        },
        [method, path, body],
      )
    },
    async addUser(adminPage, username, role = "member") {
      const inv = await ctx.api(adminPage, "POST", "/api/invites", { role, days: 7 })
      const p = await ctx.page()
      await p.goto(`${ctx.BASE}/login`)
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
      await daemon.stop()
      fake?.close()
      await internet?.stop()
    },
  }
  return ctx
}

export async function run(name, fn, options) {
  const ctx = await setup(name, options)
  let code = 0
  try {
    await fn(ctx)
    if (ctx.internet) {
      await ctx.stopDaemon()
      ctx.errors.push(...ctx.internet.violations())
    }
    assert(ctx.errors.length === 0, `page errors, CSP or protocol violations:\n  ${ctx.errors.join("\n  ")}`)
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

export function watchScreen(canvas) {
  const diff = (keep) =>
    canvas.evaluate((c, keep) => {
      const now = c.getContext("2d").getImageData(0, 0, c.width, c.height).data
      const before = window.__shot
      if (keep) window.__shot = now
      if (before?.length !== now.length) return -1
      let count = 0
      for (let i = 0; i < now.length; i += 4) if (before[i] !== now[i] || before[i + 1] !== now[i + 1] || before[i + 2] !== now[i + 2]) count++
      return count
    }, keep)
  const changed = async (want) => {
    if (!want) {
      await canvas.page().waitForTimeout(700)
      return diff(true)
    }
    for (let last = -2, start = Date.now(); Date.now() - start < 3000;) {
      await canvas.page().waitForTimeout(100)
      const n = await diff(false)
      if (n >= want && n === last) break
      last = n
    }
    return diff(true)
  }
  const settle = async () => {
    for (let i = 0, quiet = 0; i < 20 && quiet < 2; i++) quiet = (await changed()) > 200 ? 0 : quiet + 1
  }
  return { changed, settle }
}

export function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}
