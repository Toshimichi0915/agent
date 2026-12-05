import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { connect, type Socket } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import type { BrowserContext } from "playwright-core"

import { TOO_MUCH_SITE_DATA } from "../shared/exec.ts"
import type { Port } from "./port.ts"
import type { Handlers } from "./tools.ts"

const DISPLAY = ":0"
const SCREEN = { width: 1280, height: 800 }
const X_SOCKET = "/tmp/.X11-unix/X0"
const VNC_SOCKET = "/tmp/hortus-vnc.sock"
const PROFILE = "/home/agent/sign-in-profile"
const START_TIMEOUT_MS = 15_000
const MARKER = /^[0-9a-f]{32}$/

const MAX_SITE_DATA_BYTES = 8 * 1024 * 1024

export function bridgeVnc(port: Port, dial: () => Socket): (marker: string) => void {
  let awaiting: string | null = null
  let seen = Buffer.alloc(0)
  let socket: Socket | undefined
  port.onData((chunk) => {
    if (awaiting === null) return void socket?.write(chunk)
    seen = Buffer.concat([seen, chunk])
    const at = seen.indexOf(awaiting)
    if (at < 0) return void (seen = seen.subarray(-awaiting.length))
    const early = seen.subarray(at + awaiting.length)
    void port.write(Buffer.from(awaiting))
    awaiting = null
    const fresh = (socket = dial())
    fresh.on("error", () => fresh.destroy())
    fresh.on("data", (data) => {
      if (socket !== fresh) return
      fresh.pause()
      void port.write(data).then(() => fresh.resume())
    })
    fresh.write(early)
  })
  return (marker) => {
    socket?.destroy()
    socket = undefined
    seen = Buffer.alloc(0)
    awaiting = marker
  }
}

async function started(command: string, args: string[], socket: string, what: string): Promise<void> {
  spawn(command, args, { stdio: "ignore" }).on("error", () => {})
  for (const deadline = Date.now() + START_TIMEOUT_MS; !existsSync(socket); await sleep(50)) {
    if (Date.now() > deadline) throw new Error(`${what} did not start.`)
  }
}

export function createLogin(port: Port): Pick<Handlers, "login_start" | "vnc_connect" | "storage_state"> {
  const expectMarker = bridgeVnc(port, () => connect(VNC_SOCKET))
  let desktop: Promise<void> | undefined
  let browser: Promise<BrowserContext> | undefined

  async function startDesktop(): Promise<void> {
    await started("Xvfb", [DISPLAY, "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`, "-nolisten", "tcp"], X_SOCKET, "The virtual screen")
    await started(
      "x11vnc",
      ["-display", DISPLAY, "-unixsock", VNC_SOCKET, "-rfbport", "0", "-rfbportv6", "0", "-forever", "-shared", "-nopw", "-norc", "-quiet"],
      VNC_SOCKET,
      "Screen sharing",
    )
  }

  function launched(): Promise<BrowserContext> {
    if (browser) return browser
    const starting = (async () => {
      const { chromium } = await import("playwright-core")
      const context = await chromium.launchPersistentContext(PROFILE, {
        headless: false,
        chromiumSandbox: true,
        viewport: null,
        ignoreDefaultArgs: ["--enable-automation"],
        args: ["--window-position=0,0", `--window-size=${SCREEN.width},${SCREEN.height}`, "--disable-blink-features=AutomationControlled"],
        env: { ...process.env, DISPLAY },
      })
      context.on("close", () => {
        if (browser === starting) browser = undefined
        void launched().catch(() => {})
      })
      return context
    })()
    starting.catch(() => browser === starting && (browser = undefined))
    return (browser = starting)
  }

  return {
    async login_start({ url }) {
      await (desktop ??= startDesktop())
      const page = (await launched()).pages()[0]
      if (url) void page?.goto(url).catch(() => {})
      return { ok: true }
    },
    vnc_connect({ marker }) {
      if (!MARKER.test(marker)) throw new Error("That is not a valid marker.")
      expectMarker(marker)
      return { ok: true }
    },
    async storage_state() {
      const { cookies, origins } = await (await launched()).storageState()
      if (Buffer.byteLength(JSON.stringify({ cookies, origins })) > MAX_SITE_DATA_BYTES) throw new Error(TOO_MUCH_SITE_DATA)
      return { cookies, origins }
    },
  }
}
