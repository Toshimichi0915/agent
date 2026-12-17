#!/usr/bin/env node
import { join } from "node:path"

import type { ExecEvent } from "../shared/exec.ts"
import { createBrowser, launchChromium } from "./browser.ts"
import { createChecks } from "./check.ts"
import { createLogin } from "./login.ts"
import { createPodman } from "./podman.ts"
import { EXEC_FD, openPort, SERVICES_FD, SSH_FD, VNC_FD, WEB_FD } from "./port.ts"
import { createScans, type ScanEnv } from "./scan.ts"
import { createSecrets } from "./secrets.ts"
import { serve } from "./server.ts"
import { createServiceHost } from "./services.ts"
import { seedHome, serveShell } from "./shell.ts"
import { createTools, type Handlers } from "./tools.ts"
import { createWebHost } from "./web.ts"

const kind = process.env.HORTUS_VM_KIND ?? "execution"
const port = openPort(EXEC_FD)
if (kind === "shell" || kind === "web" || kind === "check" || kind === "service") {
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
if (web) serveShell(openPort(WEB_FD), { cwd: "/workspace", sftpServer: "", agentDir: "/tmp/hortus-none", env: {}, dial: web.dial })
const podman = process.env.CONTAINERS_CONF ? createPodman({ runtimeDir: process.env.XDG_RUNTIME_DIR!, idleS: kind === "service" ? 60 : 300 }) : null
const services = podman && kind === "service" ? createServiceHost(podman, { secretsDir: SECRETS, emit: (event) => emit(event) }) : null
if (podman && !services) podman.listen(join(process.env.XDG_RUNTIME_DIR!, "podman/podman.sock"))
if (services && !process.env.HORTUS_OFFLINE) {
  serveShell(openPort(SERVICES_FD), { cwd: "/", sftpServer: "", agentDir: "/tmp/hortus-none", env: {}, dial: services.dial })
  services.reportSizes()
}
const browser = createBrowser({ storageStatePath: join(SECRETS, "storageState.json"), launch: launchChromium })
const secrets = createSecrets(SECRETS, browser.storageChanged)
const scanEnv: ScanEnv = { workspace: "/workspace", uploads: "/uploads", forbidden: [SECRETS, "/proc"], retryStale: kind === "plan" }
const { git_inspect, ...files } = createTools({ ...scanEnv, spillDir: "/tmp/hortus-output", env: process.env, secretEnv: secrets.env })
const tools: Partial<Handlers> =
  kind === "shell"
    ? {}
    : kind === "check"
      ? createChecks({ workspace: "/workspace", secretsDir: SECRETS, tmpRoot: "/tmp", baseEnv: process.env, killAllWhenIdle: true })
      : services
        ? services.handlers
        : web
          ? { web_sites: web.web_sites, web_restart: web.web_restart, web_shutdown: web.web_shutdown }
          : kind === "inspect"
            ? { git_inspect }
            : { ...files, ...createScans(scanEnv) }
if (kind === "execution") Object.assign(tools, { secrets: secrets.sync, browser: browser.handle })
if (podman) tools.registries = podman.registries
if (kind === "login") Object.assign(tools, createLogin(openPort(VNC_FD)))

emit = serve({ write: (text) => void port.write(Buffer.from(text)), onData: port.onData }, tools, kind).emit
