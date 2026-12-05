#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { request } from "node:http"
import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { text } from "node:stream/consumers"
import { Command } from "commander"

import { loadConfig } from "../daemon/config.ts"
import { expandHome, resolvePaths } from "../daemon/paths.ts"
import { buildImage } from "../daemon/vm/image.ts"
import { WEB_SERVICE_IDS, WEB_SERVICES, webServiceOf } from "../shared/search.ts"
import { webErrorText } from "../shared/wording.ts"

function call<T>(path: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: resolvePaths().cliSock, path, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let text = ""
      res.on("data", (chunk) => (text += chunk))
      res.on("end", () => {
        const data = JSON.parse(text || "{}") as T & { error?: string }
        if (res.statusCode === 200) resolve(data)
        else reject(new Error(data.error ?? `hortusd answered ${res.statusCode}`))
      })
    })
    req.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" || e.code === "ECONNREFUSED" ? new Error("hortusd is not running. Start it with `hortusd` first.") : e),
    )
    req.end(JSON.stringify(payload))
  })
}

let piped: Promise<string[]> | undefined

async function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) {
    piped ??= text(process.stdin).then((input) => input.replace(/\n$/, "").split("\n"))
    const answer = (await piped).shift()
    if (answer === undefined) throw new Error(`No answer was given for "${question.trim()}"`)
    return answer.replace(/\r$/, "")
  }
  let muted = false
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk)
      done()
    },
  })
  const rl = createInterface({ input: process.stdin, output, terminal: true })
  try {
    const answer = rl.question(question)
    muted = hidden
    return await answer
  } finally {
    rl.close()
    if (hidden) process.stdout.write("\n")
  }
}

const program = new Command("hortus").description("hortus admin CLI (talks to the local hortusd)")

program
  .command("init")
  .description("create the first System Admin")
  .option("-u, --username <name>")
  .action(async (opts: { username?: string }) => {
    const username = opts.username ?? (await ask("Admin username: "))
    const password = await ask("Password (12+ characters): ", true)
    if (process.stdin.isTTY && password !== (await ask("Repeat password: ", true))) throw new Error("The two passwords don't match.")
    const created = await call<{ username: string }>("/init", { username, password })
    console.log(`Created System Admin "${created.username}". Sign in at the Console to continue.`)
  })

program
  .command("invite")
  .description("manage invite codes")
  .command("create")
  .option("--role <role>", "member or system_admin", "member")
  .option("--days <days>", "days until the code expires", "7")
  .action(async (opts: { role: string; days: string }) => {
    const invite = await call<{ code: string; expiresAt: string }>("/invite", { role: opts.role, days: Number(opts.days) })
    console.log(`Invite code (shown once): ${invite.code}\nExpires: ${invite.expiresAt}`)
  })

program
  .command("user")
  .description("manage users")
  .command("reset-password <username>")
  .action(async (username: string) => {
    const reset = await call<{ password: string }>("/reset-password", { username })
    console.log(`Temporary password for ${username} (shown once): ${reset.password}\nAll of their Console sessions were signed out.`)
  })

program
  .command("provider")
  .description("manage LLM provider API keys")
  .command("set <name>")
  .description(
    `store an API key (encrypted) for a provider, e.g. anthropic, openai, openrouter, or a web search service: ${WEB_SERVICE_IDS.map((id) => `search:${id}`).join(", ")}`,
  )
  .option("--api <format>", "API format: anthropic, openai_chat, or openai_responses")
  .option("--base-url <url>", "override the provider's API endpoint")
  .option("--read-pages", "web search services only: also read pages that refuse hortus, need JavaScript or are PDFs")
  .option("--no-read-pages", "web search services only: stop reading pages through this service")
  .option("--no-key", "web search services that work without a key: remove the stored API key and don't ask for one")
  .option(
    "--set <setting=value>",
    "web search services only: a service setting such as the model, e.g. --set model=gpt-6-luna; repeat for more, and give an empty value to go back to the default",
    (pair: string, all: string[]) => [...all, pair],
    [],
  )
  .action(async (name: string, opts: { api?: string; baseUrl?: string; readPages?: boolean; key: boolean; set: string[] }) => {
    const options = Object.fromEntries(
      opts.set.map((pair) => {
        const at = pair.indexOf("=")
        if (at < 1) throw new Error(`Write --set as setting=value, for example --set model=gpt-6-luna (got "${pair}").`)
        return [pair.slice(0, at).trim(), pair.slice(at + 1).trim()]
      }),
    )
    const service = webServiceOf(name.trim())
    const keyless = !!service && WEB_SERVICES[service].key === "none"
    const blank = !service ? "" : WEB_SERVICES[service].key === "required" ? " (Enter keeps a stored key)" : " (Enter keeps a stored key, or goes without one)"
    const apiKey = keyless || !opts.key ? "" : (process.env.HORTUS_PROVIDER_KEY ?? (await ask(`API key for ${name}${blank}: `, true)))
    await call("/provider", {
      name,
      api: opts.api,
      apiKey,
      baseUrl: opts.baseUrl,
      readPages: opts.readPages,
      ...(opts.key ? {} : { clearKey: true }),
      ...(opts.set.length ? { options } : {}),
    })
    console.log(`Saved "${name}".`)
  })

program
  .command("cred")
  .description("manage credentials")
  .command("import-storage-state <file>")
  .description("store a Playwright storageState JSON file (cookies and local storage) as a user's personal browser sign-in; only data for --domains is kept")
  .requiredOption("--user <username>", "the user who owns the credential (the import runs with their permissions)")
  .requiredOption("--domains <list>", "comma-separated sites the sign-in is for, e.g. github.com,gist.github.com")
  .option("--name <name>", "name for a new credential")
  .option("--credential <id>", "replace the sign-in of this existing credential instead of creating one")
  .option("--description <text>", "what the sign-in is for", "")
  .action(async (file: string, opts: { user: string; name?: string; credential?: string; description: string; domains: string }) => {
    if (!opts.name === !opts.credential) throw new Error("Give either --name (new credential) or --credential (replace an existing one).")
    let storageState: unknown
    try {
      storageState = JSON.parse(readFileSync(file, "utf8"))
    } catch (error) {
      throw new Error(`${file} could not be read as JSON: ${(error as Error).message}`, { cause: error })
    }
    const targetDomains = opts.domains
      .split(",")
      .map((domain) => domain.trim())
      .filter(Boolean)
    await call("/cred/import-storage-state", {
      username: opts.user,
      name: opts.name,
      credentialId: opts.credential,
      description: opts.description,
      targetDomains,
      storageState,
    })
    console.log(
      opts.credential
        ? "Replaced the stored sign-in."
        : `Saved "${opts.name}" as a personal browser sign-in of ${opts.user}. Enable it in a workspace to use it.`,
    )
  })

program
  .command("image")
  .description("manage the microVM image")
  .command("build")
  .description("build the guest kernel, initramfs and root filesystem (needs docker or podman)")
  .action(async () => {
    const paths = resolvePaths()
    const imageDir = expandHome(loadConfig(paths).vm.image_dir, paths.home)
    await buildImage(imageDir, (line) => console.log(line))
    console.log(`Image ready in ${imageDir}. New VMs use it immediately.`)
  })

program
  .command("ssh")
  .description("workspace SSH access")
  .command("fingerprint")
  .description("print the SSH host key fingerprint, so people can check it the first time they connect")
  .action(async () => {
    const { fingerprint } = await call<{ fingerprint: string }>("/ssh/fingerprint", {})
    console.log(`ED25519 ${fingerprint}`)
  })

const web = program.command("web").description("web app sandboxes")
web
  .command("status")
  .description("list workspaces that host web apps and the state of their web sandboxes")
  .action(async () => {
    const { baseDomain, workspaces } = await call<{
      baseDomain: string | null
      workspaces: { id: string; name: string; sites: number; enabled: number; status: string; error: string | null }[]
    }>("/web/status", {})
    console.log(baseDomain ? `Web hosting is on for *.${baseDomain}.` : "Web hosting is off (web.base_domain is not set).")
    for (const w of workspaces) console.log(`${w.id}  ${w.name}  ${w.enabled}/${w.sites} apps on  ${w.status}${w.error ? `  ${webErrorText(w.error)}` : ""}`)
  })
for (const [action, description, done] of [
  ["start", "start the web sandbox of a workspace", "Started"],
  ["stop", "stop the web sandbox of a workspace; its apps stay stopped until someone starts it again", "Stopped"],
  ["reboot", "restart the web sandbox of a workspace (starts it if it is stopped)", "Restarted"],
] as const) {
  web
    .command(`${action} <workspace_id>`)
    .description(description)
    .action(async (workspaceId: string) => {
      await call(`/web/${action}`, { workspaceId })
      console.log(`${done} the web sandbox of ${workspaceId}.`)
    })
}

program
  .command("pause")
  .description("stop all LLM spending: running turns halt at the next step and nothing new starts")
  .action(async () => {
    await call("/paused", { paused: true })
    console.log("hortus is paused. Run `hortus resume` to continue.")
  })

program
  .command("resume")
  .description("resume after `hortus pause`")
  .action(async () => {
    await call("/paused", { paused: false })
    console.log("hortus resumed.")
  })

program.parseAsync().catch((e: Error) => {
  console.error(`hortus: ${e.message}`)
  process.exit(1)
})
