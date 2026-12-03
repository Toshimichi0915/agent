#!/usr/bin/env node
import { join } from "node:path"
import { createBrowser, launchChromium } from "./browser.ts"
import { createLogin } from "./login.ts"
import { EXEC_FD, openPort, VNC_FD } from "./port.ts"
import { createScans, type ScanEnv } from "./scan.ts"
import { createSecrets } from "./secrets.ts"
import { serve } from "./server.ts"
import { createTools, type Handlers } from "./tools.ts"

const kind = process.env.HORTUS_VM_KIND ?? "execution"
const port = openPort(EXEC_FD)
const SECRETS = "/run/hortus-secrets"
const browser = createBrowser({ storageStatePath: join(SECRETS, "storageState.json"), launch: launchChromium })
const secrets = createSecrets(SECRETS, browser.storageChanged)
const scanEnv: ScanEnv = { workspace: "/workspace", uploads: "/uploads", forbidden: [SECRETS, "/proc"], retryStale: kind === "plan" }
const { git_inspect, ...files } = createTools({ ...scanEnv, env: process.env, secretEnv: secrets.env })
const tools: Partial<Handlers> = kind === "inspect" ? { git_inspect } : { ...files, ...createScans(scanEnv) }
if (kind === "execution") Object.assign(tools, { secrets: secrets.sync, browser: browser.handle })
if (kind === "login") Object.assign(tools, createLogin(openPort(VNC_FD)))

serve({ write: (text) => void port.write(Buffer.from(text)), onData: port.onData }, tools, kind)
