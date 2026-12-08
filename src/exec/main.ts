#!/usr/bin/env node
import { join } from "node:path"

import type { ExecEvent } from "../shared/exec.ts"
import { createBrowser, launchChromium } from "./browser.ts"
import { createChecks } from "./check.ts"
import { createLogin } from "./login.ts"
import { EXEC_FD, openPort, SSH_FD, VNC_FD, WEB_FD } from "./port.ts"
import { createScans, type ScanEnv } from "./scan.ts"
import { createSecrets } from "./secrets.ts"
import { serve } from "./server.ts"
import { seedHome, serveShell } from "./shell.ts"
import { createTools, type Handlers } from "./tools.ts"
import { createWebHost } from "./web.ts"

const kind = process.env.HORTUS_VM_KIND ?? "execution"
const port = openPort(EXEC_FD)
if (kind === "shell" || kind === "web" || kind === "check") {
  process.title = "hortus-exec"
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => {})
}
if (kind === "shell") {
  seedHome("/home/agent", "/etc/skel")
  serveShell(openPort(SSH_FD), { cwd: "/workspace", sftpServer: "/usr/lib/openssh/sftp-server", agentDir: "/tmp/hortus-ssh-agent", env: process.env })
}
const SECRETS = "/run/hortus-secrets"
let emit: (event: ExecEvent) => void = () => {}
const web = kind === "web" ? createWebHost({ workspace: "/workspace", secretsDir: SECRETS, baseEnv: process.env, emit: (event) => emit(event) }) : null
if (web) serveShell(openPort(WEB_FD), { cwd: "/workspace", sftpServer: "", agentDir: "/tmp/hortus-none", env: {}, appPorts: web.ports })
const browser = createBrowser({ storageStatePath: join(SECRETS, "storageState.json"), launch: launchChromium })
const secrets = createSecrets(SECRETS, browser.storageChanged)
const scanEnv: ScanEnv = { workspace: "/workspace", uploads: "/uploads", forbidden: [SECRETS, "/proc"], retryStale: kind === "plan" }
const { git_inspect, ...files } = createTools({ ...scanEnv, spillDir: "/tmp/hortus-output", env: process.env, secretEnv: secrets.env })
const tools: Partial<Handlers> =
  kind === "shell"
    ? {}
    : kind === "check"
      ? createChecks({ workspace: "/workspace", secretsDir: SECRETS, tmpRoot: "/tmp", baseEnv: process.env, killAllWhenIdle: true })
      : web
        ? { web_sites: web.web_sites, web_restart: web.web_restart, web_shutdown: web.web_shutdown }
        : kind === "inspect"
          ? { git_inspect }
          : { ...files, ...createScans(scanEnv) }
if (kind === "execution") Object.assign(tools, { secrets: secrets.sync, browser: browser.handle })
if (kind === "login") Object.assign(tools, createLogin(openPort(VNC_FD)))

emit = serve({ write: (text) => void port.write(Buffer.from(text)), onData: port.onData }, tools, kind).emit
