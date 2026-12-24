import { resolve } from "node:path"
import type { Command } from "commander"

import { resolvePaths } from "../daemon/paths.ts"
import type { Preview, RelayStatus, Result, Start, Started } from "../daemon/relay/admin.ts"
import { readCaBundle } from "../daemon/relay/dial.ts"
import { awaitApproval, checkLogin, enrollWithToken, Refusal, startLogin, type Enrollment, type Relay, type Server } from "../daemon/relay/enroll.ts"
import { label } from "../daemon/relay/grammar.ts"
import { keyFingerprint, tokenId } from "../daemon/relay/identity.ts"
import type { CaaRecords, RelayCertificate, RelayView, TermsOffer } from "../shared/model.ts"
import { hortusProxyCommand } from "../shared/ssh.ts"
import { certificateErrorText, leftSettingText, planLimits } from "../shared/wording.ts"
import { ask, call } from "./io.ts"
import { pipeSsh } from "./relay-ssh.ts"

const WAIT_MS = 30_000
const POLL_MS = 500
const STATUS_HINT = "`hortus relay status` shows how it is going."
const LABEL_RULE = "lowercase letters, digits and hyphens, at most 63, with a letter or digit first and last"

type RelayOptions = { endpoint?: string; ca?: string; spkiPin?: string; name?: string; replace?: boolean }
type EnrollOptions = RelayOptions & { token?: string | true; instanceId?: string }

const status = () => call<RelayStatus>("/relay/status", {})
const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`
const shown = (value: unknown) => (value === null ? "not set" : String(value))

function printTable(rows: string[][]): void {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)))
  for (const row of rows) console.log(`  ${row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ")}`.trimEnd())
}

async function confirmed(question: string): Promise<boolean> {
  return /^y(es)?$/i.test((await ask(`${question} [y/N] `)).trim())
}

async function accepts({ name, termsUrl }: TermsOffer): Promise<boolean> {
  console.log(`\nhortus gets its certificates from ${name}. Their names become public in certificate logs.`)
  return confirmed(`Do you accept the terms of service of ${name}${termsUrl ? ` (${termsUrl})` : ""}?`)
}

async function settled(isSettled: (now: RelayStatus) => boolean): Promise<RelayStatus> {
  const until = Date.now() + WAIT_MS
  for (;;) {
    const now = await status()
    if (isSettled(now) || Date.now() > until) return now
    await new Promise((next) => setTimeout(next, POLL_MS))
  }
}

function remindOfTerms({ termsToAccept }: RelayStatus): void {
  if (!termsToAccept) return
  console.log(`\nhortus can't get certificates until someone accepts the terms of service of ${termsToAccept.name}. Run \`hortus relay enroll\` to do that.`)
}

async function reportConnection(): Promise<void> {
  const now = await settled(({ relay }) => !!(relay!.connectedSince || relay!.problem))
  const { endpoint, consoleHost, connectedSince, problem } = now.relay!
  if (connectedSince) {
    console.log(`Connected to ${endpoint}. The Console is at https://${consoleHost} as soon as it has its certificate.`)
  } else console.log(`hortus isn't connected to the relay yet. ${problem ? `${problem} ` : ""}It keeps trying. ${STATUS_HINT}`)
  remindOfTerms(now)
}

async function addressOf(opts: RelayOptions, { savedEndpoint }: RelayStatus): Promise<Start["relay"]> {
  if (opts.endpoint === undefined && savedEndpoint) console.log(`Relay: ${savedEndpoint} (from relay.endpoint; --endpoint chooses another one)`)
  const endpoint = opts.endpoint ?? savedEndpoint ?? (await ask("Address of the relay, such as relay.example.net: "))
  return { endpoint: endpoint.trim(), ca_bundle: opts.ca ?? null, spki_pin: opts.spkiPin ?? null }
}

async function withKey<T>(start: Start, name: string | undefined, use: (relay: Relay, server: Server, started: Started) => Promise<T>): Promise<[Started, T]> {
  const started = await call<Started>("/relay/enroll/start", start)
  const { endpoint, ca_bundle, spki_pin } = started.relay
  const relay = { endpoint, ca: readCaBundle(ca_bundle, resolvePaths().home), pin: spki_pin }
  try {
    return [started, await use(relay, { publicKey: started.publicKey, version: started.version, name }, started)]
  } catch (error) {
    if (start.fresh || !(error instanceof Refusal && error.status === 409)) throw error
    return withKey({ ...start, fresh: true }, name, use)
  }
}

async function finish({ publicKey, relay }: Started, { answer, pin }: Enrollment, isEnrolled: boolean): Promise<void> {
  const result: Result = { publicKey, relay: { ...relay, spki_pin: pin }, answer }
  const { configFile, instanceId, consoleHost, webBaseDomain, changes, terms } = await call<Preview>("/relay/enroll/preview", result)
  const console_ = changes.find(({ setting }) => setting === "console.base_url")
  const asks = changes.some(({ setting }) => setting === "console.base_url" || setting === "web.base_domain")

  console.log(
    isEnrolled
      ? `\n${relay.endpoint} enrolls this server as "${instanceId}":\n`
      : `\nhortus connects to ${relay.endpoint} as "${instanceId}". The relay's configuration needs this server's public key and these names under that ID:\n`,
  )
  printTable([
    ["Console", `https://${consoleHost}`],
    ["Web apps", webBaseDomain ? `https://<name>.${webBaseDomain}` : "none"],
  ])
  const agreed = async () => {
    if (asks) {
      console.log(`\nFor that, these settings change in ${configFile}:\n`)
      printTable(changes.map(({ setting, from, to }) => [setting, shown(from), "->", shown(to)]))
      if (console_) {
        const passkeys =
          new URL(String(console_.from)).hostname !== consoleHost ? " Passkeys belong to that address, so sign in with a password and add new ones." : ""
        console.log(`\nThe Console then no longer works at ${shown(console_.from)}.${passkeys}`)
      }
      console.log()
      if (!(await confirmed("Change them?"))) return false
    }
    return !terms || (await accepts(terms))
  }
  const refused = `Nothing was changed on this server.${isEnrolled ? ` To go on after all, run the same command again within 10 minutes: ${relay.endpoint} has already enrolled it.` : ""}`
  const agrees = await agreed().catch((error: Error) => {
    throw new Error(`${error.message}. ${refused}`)
  })
  if (!agrees) throw new Error(refused)

  const { restartNeeded } = await call<{ restartNeeded: boolean }>("/relay/enroll/finish", { ...result, termsAccepted: terms?.directoryUrl ?? null })
  console.log(isEnrolled ? `\nThis server is enrolled with ${relay.endpoint} as "${instanceId}".` : "\nSaved.")
  if (restartNeeded) console.log(`Restart hortusd to start using the relay. The Console is then at https://${consoleHost}.`)
  else await reportConnection()
}

async function enroll(opts: EnrollOptions): Promise<void> {
  if (opts.token !== undefined && opts.instanceId) throw new Error("Give either --token or --instance-id, not both.")
  const now = await status()
  if (now.notEnrollable && !opts.replace) {
    if (!now.relay || !now.termsToAccept) throw new Error(now.notEnrollable)
    if (Object.keys(opts).length) {
      throw new Error(`${now.notEnrollable} To only accept the terms of service of ${now.termsToAccept.name}, run \`hortus relay enroll\` without options.`)
    }
    return renewTerms(now, now.termsToAccept)
  }
  if (opts.name && opts.token === undefined) {
    throw new Error("--name only works with --token. In the relay's own configuration, you choose the instance ID and the names yourself.")
  }
  const { replace } = opts
  const relay = await addressOf(opts, now)
  if (opts.token !== undefined) {
    const token = (opts.token === true ? await ask("Enrollment token: ", true) : opts.token).trim()
    if (!/^[\x21-\x7e]{1,256}$/.test(token)) throw new Error("That isn't a complete enrollment token. Copy it again, without spaces or line breaks.")
    const start = { relay, tokenId: tokenId(token), replace }
    return finish(...(await withKey(start, opts.name, (at, server) => enrollWithToken(at, token, server))), true)
  }
  const started = await call<Started>("/relay/enroll/start", { relay, finishes: !!opts.instanceId, replace })
  const { names } = started
  if (!names) {
    throw new Error(
      `If the relay's operator gave you a token, run \`hortus relay enroll --token\`. If you can sign in to the relay in a browser, run \`hortus relay login\`. To add this server to the relay's own configuration instead, first set console.base_url in ${now.configFile} to the https:// address that the Console gets behind the relay, such as https://hortus.example.net, and web.base_domain to the domain for web apps, if there is one. Then run this command again.`,
    )
  }
  if (opts.instanceId) return finish(started, { answer: { instance_id: opts.instanceId, ...names }, pin: started.relay.spki_pin }, false)
  console.log(`Add this server to the relay's configuration, with an instance ID of your choice (${LABEL_RULE}):\n`)
  printTable([
    ["Public key", started.publicKey],
    ["Console", names.console_host],
    ["Web apps", names.web_base_domain ?? "none"],
  ])
  const given = [...(opts.ca ? ["--ca", opts.ca] : []), ...(opts.spkiPin ? ["--spki-pin", opts.spkiPin] : []), ...(replace ? ["--replace"] : [])]
  console.log(`\nThen finish with:\n\n  ${["hortus relay enroll --endpoint", started.relay.endpoint, ...given, "--instance-id <instance ID>"].join(" ")}\n`)
  console.log("If the relay's operator gave you a token instead, run `hortus relay enroll --token`.")
}

async function renewTerms({ relay, restartNeeded }: RelayStatus, terms: TermsOffer): Promise<void> {
  console.log(`This server is enrolled with ${relay!.endpoint} as "${relay!.instanceId}".`)
  if (!(await accepts(terms))) throw new Error("Nothing was changed. Without this, hortus can't get or renew its certificates.")
  await call("/relay/terms", { directoryUrl: terms.directoryUrl })
  console.log(`\n${restartNeeded ? "Restart hortusd, then it" : "hortus now"} gets its certificates from ${terms.name}.`)
}

async function login(opts: RelayOptions): Promise<void> {
  const now = await status()
  if (now.notEnrollable && !opts.replace) throw new Error(now.notEnrollable)
  const start: Start = { relay: await addressOf(opts, now), login: true, replace: opts.replace }
  const approve = async (relay: Relay, server: Server, { login: saved }: Started): Promise<Enrollment | "start over"> => {
    if (saved) {
      const outcome = await checkLogin(relay, saved).catch((error) => {
        if (error instanceof Refusal && error.status === 429) return "pending" as const
        throw error
      })
      if (outcome === "expired" || outcome === "denied") return "start over"
      if (outcome !== "pending") return outcome
    }
    const codes = saved ?? (await startLogin(relay, server))
    if (!saved) await call("/relay/enroll/login", { publicKey: server.publicKey, login: codes })
    console.log(`\nOpen ${codes.verification_url} in a browser, sign in, and enter this code:\n\n  ${codes.user_code}\n`)
    console.log(`Approve it only if the page shows this fingerprint:\n\n  ${keyFingerprint(server.publicKey)}\n`)
    console.log("Waiting for the approval. Ctrl-C stops; the same command then goes on with this code.")
    const outcome = await awaitApproval(relay, codes, (until) =>
      console.log(
        `${relay.endpoint} limits how often hortus may ask, so hortus waits until ${when(until.toISOString())}. An approval before that is noticed then.`,
      ),
    )
    if (outcome === "expired") throw new Error("The code has expired. Run `hortus relay login` again for a new one.")
    if (outcome === "denied") throw new Error("The enrollment was denied in the browser. Nothing was changed on this server.")
    return outcome
  }
  let [started, outcome] = await withKey(start, opts.name, approve)
  if (outcome === "start over") [started, outcome] = await withKey({ ...start, fresh: true }, opts.name, approve)
  await finish(started, outcome as Enrollment, true)
}

async function turnOn(): Promise<void> {
  const { restartNeeded } = await call<{ restartNeeded: boolean }>("/relay/on", { on: true })
  if (restartNeeded) console.log("Relay use is on in hortusd.json. Restart hortusd to start using the relay.")
  else await reportConnection()
}

async function turnOff(): Promise<void> {
  const { leaving } = await call<{ leaving: boolean }>("/relay/on", { on: false })
  if (leaving) console.log("Telling the relay that this server no longer uses it...")
  const now = await settled(({ relay }) => !relay?.leavingSince || !!relay.problem)
  const { relay } = now
  if (relay?.leavingSince) console.log(`Relay use is off, but ${notConfirmed(relay)}`)
  else if (leaving) console.log(`Relay use is off. ${relay!.problem ?? `${relay!.endpoint} deleted this server's addresses and custom domains.`}`)
  else console.log("Relay use is off.")
  for (const warning of leftovers(now)) console.log(warning)
}

function leftovers({ relay, configFile }: RelayStatus): string[] {
  if (!relay || (relay.restart?.enabled ?? relay.enabled)) return []
  return relay.leftWhenOff.map((left) => leftSettingText(left, configFile))
}

const notConfirmed = ({ endpoint, problem }: RelayView) =>
  `${endpoint} hasn't confirmed yet that it deleted this server's addresses and custom domains. ${problem ? `${problem} ` : ""}hortus keeps trying for 7 days. ${STATUS_HINT}`

const isValid = ({ validUntil }: RelayCertificate) => !!validUntil && Date.parse(validUntil) > Date.now()

function certificateText(certificate: RelayCertificate | undefined): string[] {
  if (!certificate) return []
  const { validUntil, isOrdering } = certificate
  if (isValid(certificate)) return [`certificate valid until ${when(validUntil!)}`]
  if (isOrdering) return ["getting a certificate now"]
  return [validUntil ? `the certificate expired on ${when(validUntil)}` : "no certificate yet"]
}

function reportProblem(certificate: RelayCertificate, isConnected: boolean): void {
  const { name, isOrdering, error, retryAt } = certificate
  const isWaiting = !!retryAt && Date.parse(retryAt) > Date.now()
  if (isOrdering || (!error && (isValid(certificate) || !isWaiting))) return
  const failed = isValid(certificate) ? `The certificate of ${name} couldn't be renewed.` : `hortus couldn't get a certificate for ${name}.`
  const problem = error ? `${failed} ${certificateErrorText(error)}` : `hortus was interrupted while it was getting a certificate for ${name}.`
  const next = isWaiting ? `The next attempt is at ${when(retryAt)}` : "The next attempt is due now"
  console.log(`\n${problem} ${next}${isConnected ? "" : ", if hortus is connected to the relay by then"}.`)
}

async function showStatus(): Promise<void> {
  const now = await status()
  const { relay } = now
  if (!relay) {
    console.log(
      "This server isn't enrolled with a relay. Enroll it with `hortus relay login` or `hortus relay enroll --token`, depending on what the relay offers.",
    )
    return
  }
  const { endpoint, consoleHost, webBaseDomain, enabled, connectedSince, leavingSince, problem, certificates, plan } = relay
  const state = enabled
    ? connectedSince
      ? `connected since ${when(connectedSince)}`
      : `not connected. ${problem ?? "hortus is connecting."}`
    : leavingSince
      ? `off since ${when(leavingSince)}, but ${notConfirmed(relay)}`
      : ["off", problem].filter(Boolean).join(". ")
  const withCertificate = (url: string, name: string) => [url, ...certificateText(certificates.find((one) => one.name === name))].join(", ")
  const viaSsh = enabled && relay.sshServerOn && relay.settings.ssh && relay.features.ssh.isOffered !== false
  const limits = [...planLimits(plan), ...(plan.upgradeUrl ? [`change it at ${plan.upgradeUrl}`] : [])]
  const planName = plan.name === "oss" ? null : plan.name
  printTable([
    ["Relay", `${endpoint}, enrolled as "${relay.instanceId}"`],
    ["State", state],
    ["Console", withCertificate(`https://${consoleHost}`, consoleHost)],
    ...(webBaseDomain ? [["Web apps", withCertificate(`https://<name>.${webBaseDomain}`, `*.${webBaseDomain}`)]] : []),
    [
      "SSH",
      viaSsh
        ? `through the relay: ssh -o ProxyCommand="${hortusProxyCommand(now.privateAuthority ? "<file>" : null)}" <workspace ID>@${consoleHost}`
        : "not through the relay",
    ],
    ...(planName ? [["Plan", [planName, ...limits].join(", ")]] : limits.length ? [["Limits", limits.join(", ")]] : []),
  ])
  for (const certificate of certificates) reportProblem(certificate, !!connectedSince)
  const warnings = leftovers(now)
  if (warnings.length) console.log(`\n${warnings.join("\n")}`)
  else if (now.restartNeeded) console.log(`\nThe relay settings in ${now.configFile} have changed. Restart hortusd to apply them.`)
  if (enabled) remindOfTerms(now)
}

async function showCaa(): Promise<void> {
  const { records, unknownRelayAuthority } = await call<CaaRecords>("/relay/caa", {})
  console.log("; With these DNS records, only the accounts named here can get certificates for these names and all names under them.")
  console.log("; Add them where you manage the DNS of a name. CAA records that are already there keep allowing what they allow.")
  console.log("; A name with a CNAME record can't have these too. Replace its CNAME with A and AAAA records, or add them to the domain above it instead.")
  console.log(
    "; If you host other names under one of these domains elsewhere, also allow the authorities that those names use, unless they have CAA records of their own.",
  )
  for (const { name, tag, value } of records) console.log(`${name}. IN CAA 0 ${tag} "${value}"`)
  if (unknownRelayAuthority) {
    console.log("; Incomplete: the relay gets certificates for public web apps itself, but doesn't say from which certificate authority.")
    console.log("; With the records for the web apps' domain alone, public web apps lose their certificates. Ask the relay's operator first.")
  }
}

const labelOf = (option: string) => (value: string) => {
  if (!label.safeParse(value).success) throw new Error(`${option} can't be "${value}". Use only ${LABEL_RULE}.`)
  return value
}

const fileOf = (value: string) => {
  if (!value) throw new Error("--ca needs the name of a file.")
  return resolve(value)
}

const portOf = (value: string) => {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port must be a number from 1 to 65535, not "${value}".`)
  return port
}

export function addRelayCommands(program: Command): void {
  const relay = program.command("relay").description("reach this server from the internet through a relay")
  const withRelayOptions = (command: Command) =>
    command
      .option("--endpoint <host>", "the relay's host name, with :port if it isn't 443")
      .option("--ca <file>", "PEM file with the certificate authority of a relay that uses a private one", fileOf)
      .option("--spki-pin <sha256>", "accept only a relay whose public key has this SHA-256, in hexadecimal")
      .option("--replace", "give up the enrollment in use, without waiting until its relay has deleted this server's addresses")
  const wish = ["--name <name>", "the name this server would like on the relay; the relay may pick another one", labelOf("--name")] as const
  withRelayOptions(relay.command("enroll"))
    .description("enroll this server with a token (--token), or print its key for the relay's own configuration and finish with --instance-id")
    .option("--token [token]", "enroll with a token from the relay; without a value you are asked for it, which keeps it out of the shell history")
    .option("--instance-id <id>", "finish an enrollment after adding this server's key to the relay's configuration under this ID", labelOf("--instance-id"))
    .option(...wish)
    .action(enroll)
  withRelayOptions(relay.command("login"))
    .description("enroll this server by approving it in a browser")
    .option(...wish)
    .action(login)
  relay.command("status").description("show the relay, the connection to it, this server's addresses and their certificates").action(showStatus)
  relay.command("on").description("use the relay this server is enrolled with").action(turnOn)
  relay.command("off").description("stop using the relay, and tell it to delete this server's addresses and custom domains").action(turnOff)
  relay.command("caa").description("print DNS records that limit who can get certificates for this server's names").action(showCaa)
  relay
    .command("ssh <host>")
    .description("connect standard input and output to the SSH server behind a relay; for ~/.ssh/config: ProxyCommand hortus relay ssh %h")
    .option("--port <port>", "the relay's port", "443")
    .option("--ca <file>", "PEM file with the certificate authority of a server that uses a private one", fileOf)
    .action((host: string, opts: { port: string; ca?: string }) => pipeSsh(host.toLowerCase(), portOf(opts.port), opts.ca))
}
