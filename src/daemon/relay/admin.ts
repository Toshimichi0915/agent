import { isDeepStrictEqual } from "node:util"
import type { z } from "zod"

import type {
  LeftSetting,
  OwnCertificate,
  RelayAdvancedSettings,
  RelayApp,
  RelayFeature,
  RelayFeatureState,
  RelaySaved,
  RelaySettings,
  RelayView,
  TermsOffer,
} from "../../shared/model.ts"
import {
  checkEdit,
  editConfig,
  editConfigFile,
  editedConfig,
  relayTarget,
  savedConfig,
  splitHostPort,
  type Config,
  type ConfigChange,
  type RelayTarget,
} from "../config.ts"
import type { Ctx } from "../context.ts"
import { getWorkspace } from "../core/acl.ts"
import { clearAlerts } from "../core/alerts.ts"
import { refreshHardBlocked } from "../core/egress.ts"
import type { WebSiteRow } from "../db/rows.ts"
import { conflict, invalid } from "../errors.ts"
import { certificateView, nameOfCertificate } from "./certificates.ts"
import { CLEARED_WHEN_PROVEN } from "./client.ts"
import { version } from "./connection.ts"
import { DialError, dialRelay, PIN_MISMATCH, readCaBundle } from "./dial.ts"
import { dnsTargets, siteRouting } from "./domains.ts"
import { namesIn } from "./enroll.ts"
import { hostName } from "./grammar.ts"
import { parseInitialPolicy, type Capability } from "./messages.ts"
import { planView, servesPublicApps, usageView } from "./plan.ts"
import { publishedSites } from "./routes.ts"
import {
  acceptAcmeTerms,
  acmeAccount,
  activeEnrollment,
  ANOTHER_ENROLLMENT,
  beginEnrollment,
  completeEnrollment,
  pendingEnrollment,
  pendingLogin,
  storedPolicy,
  type ActiveEnrollment,
  type Login,
} from "./store.ts"

const LETS_ENCRYPT = "acme-v02.api.letsencrypt.org"

const TRUST_CHECK_MS = 10_000

export type Names = { console_host: string; web_base_domain: string | null }
type SettingChange = { setting: string; from: unknown; to: unknown }

export type RelayStatus = {
  relay: RelayView | null
  configFile: string
  savedEndpoint: string | null
  restartNeeded: boolean
  notEnrollable: string | null
  termsToAccept: TermsOffer | null
  privateAuthority: boolean
}

const isRunning = ({ config }: Ctx, saved: Config, relay = config.relay) =>
  isDeepStrictEqual([saved.console.base_url, saved.web.base_domain, saved.relay], [config.console.base_url, config.web.base_domain, relay])

function consoleHostIn({ console }: Config): string | null {
  const { protocol, port, hostname } = new URL(console.base_url)
  return protocol === "https:" && !port && hostName.safeParse(hostname).success ? hostname : null
}

function termsOf(ctx: Ctx, directoryUrl: string): TermsOffer | null {
  if (acmeAccount(ctx, directoryUrl)?.terms_accepted) return null
  const { host } = new URL(directoryUrl)
  const known = host === LETS_ENCRYPT
  return { directoryUrl, name: known ? "Let's Encrypt" : host, termsUrl: known ? "https://letsencrypt.org/repository/" : null }
}

function notEnrollable(ctx: Ctx, saved: Config): string | null {
  const active = activeEnrollment(ctx)
  if (!active) return null
  if (ctx.config.relay.enabled || saved.relay.enabled) {
    return `This server is already enrolled with ${active.endpoint} as "${active.instance_id}". To enroll it again, run \`hortus relay off\` first. If that relay is gone for good, add --replace instead.`
  }
  if (!active.joined) return null
  return `${active.endpoint} hasn't confirmed yet that it deleted this server's former enrollment. \`hortus relay status\` shows when it has. To enroll without waiting for that, add --replace; that relay may then keep this server's addresses.`
}

function ownCertificates(ctx: Ctx, appsShareOne: boolean, apps: RelayApp[]): OwnCertificate[] {
  const { console, web } = ctx.config
  const shared = `*.${web.base_domain}`
  const passedThrough = appsShareOne ? [] : apps.filter(({ isServedByRelay, rejected }) => !isServedByRelay && !rejected)
  const names = new Map(passedThrough.map(({ id, address }) => [nameOfCertificate(ctx, address), id]))
  const isShared = appsShareOne ? web.base_domain !== null : names.has(shared)
  names.delete(shared)
  return [
    { use: "console", siteId: null, ...certificateView(ctx, new URL(console.base_url).hostname) },
    ...(isShared ? [{ use: "all_apps" as const, siteId: null, ...certificateView(ctx, shared) }] : []),
    ...[...names].map(([name, siteId]) => ({ use: "app" as const, siteId, ...certificateView(ctx, name) })),
  ]
}

function appView(ctx: Ctx, site: WebSiteRow): RelayApp {
  const { name } = getWorkspace(ctx, site.workspace_id)!
  return {
    id: site.id,
    name: site.name,
    workspaceId: site.workspace_id,
    workspaceName: name,
    created: site.created,
    visibility: site.visibility,
    address: `${site.subdomain}.${ctx.config.web.base_domain}`,
    isServedByRelay: site.visibility === "public" && servesPublicApps(ctx),
    ...siteRouting(ctx, site.id),
  }
}

function sitesOverLimit(ctx: Ctx): WebSiteRow[] {
  if (!ctx.config.web.base_domain) return []
  return ctx.db.all<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE enabled = 0 AND last_error = 'relay_quota_exceeded' ORDER BY created, id")
}

function features(ctx: Ctx): Record<RelayFeature, RelayFeatureState> {
  const { relay, ssh, web } = ctx.config
  const client = ctx.runtime.relay
  const connection = client?.current
  const stateOf = (capability: Capability): RelayFeatureState => ({
    isOffered: connection ? connection.relayOffers.has(capability) : null,
    isUsed: !!connection?.capabilities.has(capability),
  })
  const usesSsh = !!connection && relay.ssh_enabled && ssh.listen !== null
  const sharedCertificate = stateOf("dns01_wildcard")
  return {
    ssh: { isOffered: usesSsh ? !client!.refusesSsh : null, isUsed: usesSsh && !client!.refusesSsh },
    publicApps: stateOf("l7_public_edge"),
    customDomains: stateOf("custom_domains"),
    sharedCertificate: { ...sharedCertificate, isUsed: sharedCertificate.isUsed && web.base_domain !== null },
    appCertificates: { isOffered: stateOf("tls_alpn01").isOffered, isUsed: !!connection && !sharedCertificate.isUsed && web.base_domain !== null },
  }
}

const savedIn = ({ relay, console, web }: Config): RelaySaved => ({
  enabled: relay.enabled,
  consoleUrl: console.base_url,
  webBaseDomain: web.base_domain,
})

function leftWhenOff(ctx: Ctx, { console_host, web_base_domain }: ActiveEnrollment, saved: RelaySaved): LeftSetting[] {
  const { console, web } = ctx.config
  const isLost = (name: string | null, current: string | null) => name === current || (!!name && ctx.runtime.replacedRelayNames.has(name))
  const hostOf = (url: string) => new URL(url).hostname
  const left: LeftSetting[] = []
  if (hostOf(saved.consoleUrl) === console_host) {
    const former = isLost(hostOf(console.base_url), console_host) ? undefined : console.base_url
    left.push({ setting: "console.base_url", value: saved.consoleUrl, former })
  }
  if (saved.webBaseDomain === web_base_domain) {
    const former = isLost(web.base_domain, web_base_domain) ? undefined : web.base_domain
    if (web_base_domain || former) left.push({ setting: "web.base_domain", value: web_base_domain, former })
  }
  return left
}

export function relayView(ctx: Ctx, carriesThisVisit: boolean, restart = ctx.runtime.relayAfterRestart): RelayView | null {
  const active = activeEnrollment(ctx)
  if (!active) return null
  const { relay, ssh } = ctx.config
  const client = ctx.runtime.relay
  const { blocked_sni = [], blocked_domains = [] } = storedPolicy(ctx)
  const offered = features(ctx)
  const appsShareOne = relay.acme.prefer_dns01_wildcard && offered.sharedCertificate.isOffered !== false
  const apps = relay.enabled ? publishedSites(ctx).map((site) => appView(ctx, site)) : []
  return {
    endpoint: active.endpoint,
    instanceId: active.instance_id,
    consoleHost: active.console_host,
    webBaseDomain: active.web_base_domain,
    enabled: relay.enabled,
    restart,
    leftWhenOff: leftWhenOff(ctx, active, restart ?? savedIn(ctx.config)),
    leavingSince: active.leaving_since,
    connectedSince: client?.connectedSince ?? null,
    nodeId: client?.current?.nodeId ?? null,
    rttMs: client?.current?.rttMs ?? null,
    problem: client?.problem ?? null,
    tunnelPublicKey: active.public_key,
    settings: { ssh: relay.ssh_enabled, publicApps: relay.l7_public_edge, sharedCertificate: relay.acme.prefer_dns01_wildcard },
    advanced: {
      directoryUrl: relay.acme.directory_url,
      directoryCaBundle: relay.acme.ca_bundle,
      spkiPin: relay.spki_pin,
      caBundle: relay.ca_bundle,
      allowPrivateAddresses: relay.allow_private_endpoint,
    },
    features: offered,
    sshServerOn: ssh.listen !== null,
    certificates: relay.enabled ? ownCertificates(ctx, appsShareOne, apps) : [],
    apps,
    appsOverLimit: relay.enabled ? sitesOverLimit(ctx).map((site) => appView(ctx, site)) : [],
    plan: planView(ctx),
    usage: usageView(ctx),
    blocked: { addresses: blocked_sni, domains: blocked_domains },
    dnsTargets: dnsTargets(ctx),
    terms: relay.enabled ? termsOf(ctx, relay.acme.directory_url) : null,
    carriesThisVisit,
  }
}

export function relayStatus(ctx: Ctx): RelayStatus {
  const saved = savedConfig(ctx.paths)
  const restartNeeded = !isRunning(ctx, saved)
  return {
    relay: relayView(ctx, false, restartNeeded ? savedIn(saved) : null),
    configFile: ctx.paths.config,
    savedEndpoint: saved.relay.endpoint,
    restartNeeded,
    notEnrollable: notEnrollable(ctx, saved),
    termsToAccept: termsOf(ctx, saved.relay.acme.directory_url),
    privateAuthority: ctx.config.relay.acme.ca_bundle !== null,
  }
}

async function relayChanged(ctx: Ctx): Promise<void> {
  const saved = savedConfig(ctx.paths)
  ctx.runtime.relayAfterRestart = isRunning(ctx, saved) ? null : savedIn(saved)
  ctx.runtime.relay?.settingsChanged()
  ctx.runtime.broadcast("changed", {})
  if (ctx.config.relay.enabled) await refreshHardBlocked(ctx)
}

function appliesNow(ctx: Ctx, change: ConfigChange): boolean {
  const changed = structuredClone(ctx.config)
  change(changed)
  return isRunning(ctx, editedConfig(ctx.paths, change), changed.relay)
}

export async function turnRelay(ctx: Ctx, on: boolean): Promise<{ restartNeeded: boolean; leaving: boolean }> {
  const change: ConfigChange = ({ relay }) => void (relay.enabled = on)
  if (on) assertReady(ctx)
  const now = !on || appliesNow(ctx, change)
  if (now) editConfig(ctx, change)
  else editConfigFile(ctx.paths, change)
  const changed = relayChanged(ctx)
  const leaving = activeEnrollment(ctx)?.status === "leaving"
  await changed
  return { restartNeeded: !now, leaving }
}

const refused = (error: Error) => invalid(`Nothing was saved. ${error.message}`)

function assertReadable(ctx: Ctx, bundle: string): void {
  try {
    readCaBundle(bundle, ctx.paths.home)
  } catch (error) {
    throw refused(error as Error)
  }
}

async function assertTrustsRelay(ctx: Ctx, changed: Pick<Partial<RelayAdvancedSettings>, "spkiPin" | "caBundle">): Promise<void> {
  const { enabled, endpoint, ca_bundle, spki_pin } = ctx.config.relay
  if (!enabled || !endpoint) return
  const { spkiPin = spki_pin, caBundle = ca_bundle } = changed
  try {
    const target = { ...splitHostPort(endpoint, 443)!, alpn: "http/1.1", ca: readCaBundle(caBundle, ctx.paths.home), pin: spkiPin }
    const socket = await dialRelay({ ...target, signal: AbortSignal.timeout(TRUST_CHECK_MS), from: "hortusd" })
    socket.destroy()
  } catch (error) {
    if (!(error instanceof DialError) || error.kind !== "certificate") return
    if (error.code === PIN_MISMATCH ? changed.spkiPin : changed.caBundle !== undefined) throw refused(error)
  }
}

export async function changeRelaySettings(ctx: Ctx, changed: Partial<RelaySettings & RelayAdvancedSettings>): Promise<void> {
  const spkiPin = changed.spkiPin?.toLowerCase() ?? changed.spkiPin
  const change: ConfigChange = ({ relay }) => {
    relay.ssh_enabled = changed.ssh ?? relay.ssh_enabled
    relay.l7_public_edge = changed.publicApps ?? relay.l7_public_edge
    relay.allow_private_endpoint = changed.allowPrivateAddresses ?? relay.allow_private_endpoint
    relay.acme.prefer_dns01_wildcard = changed.sharedCertificate ?? relay.acme.prefer_dns01_wildcard
    relay.acme.directory_url = changed.directoryUrl ?? relay.acme.directory_url
    if (changed.directoryCaBundle !== undefined) relay.acme.ca_bundle = changed.directoryCaBundle
    if (changed.caBundle !== undefined) relay.ca_bundle = changed.caBundle
    if (spkiPin !== undefined) relay.spki_pin = spkiPin
  }
  checkEdit(ctx, change)
  for (const bundle of [changed.directoryCaBundle, changed.caBundle]) if (bundle) assertReadable(ctx, bundle)
  if (spkiPin || changed.caBundle !== undefined) await assertTrustsRelay(ctx, { spkiPin, caBundle: changed.caBundle })
  editConfig(ctx, change)
  await relayChanged(ctx)
}

function assertReady(ctx: Ctx): void {
  const active = activeEnrollment(ctx)
  if (!active) {
    throw conflict(
      "This server isn't enrolled with a Relay yet. Run `hortus relay login` or `hortus relay enroll --token`, depending on what the Relay offers.",
    )
  }
  if (consoleHostIn(savedConfig(ctx.paths))) return
  const { console_host, web_base_domain } = active
  const web = web_base_domain ? ` and web.base_domain to ${web_base_domain}` : ""
  throw conflict(`Set console.base_url to https://${console_host}${web} in ${ctx.paths.config}, then try again.`)
}

export type Start = { relay: z.input<typeof relayTarget>; tokenId?: string; login?: boolean; fresh?: boolean; finishes?: boolean; replace?: boolean }
export type Started = { publicKey: string; version: string; relay: RelayTarget & { endpoint: string }; login: Login | null; names: Names | null }

export function startEnrollment(ctx: Ctx, { relay, tokenId, login = false, fresh = false, finishes = false, replace = false }: Start): Started {
  const saved = savedConfig(ctx.paths)
  const problem = replace ? null : notEnrollable(ctx, saved)
  if (problem) throw conflict(problem)
  const { data: given, error } = relayTarget.safeParse(relay)
  if (error) throw invalid(error.issues[0]!.message.replace("relay.endpoint", "The address").replace("relay.spki_pin", "--spki-pin"))
  const { endpoint } = given
  if (!endpoint) throw invalid("Give the address of the relay.")
  const pending = pendingEnrollment(ctx)
  if (finishes && (pending?.endpoint !== endpoint || pending.token_id || pending.encrypted_login)) {
    throw conflict(
      `No key of this server is waiting to be enrolled with ${endpoint}. Run \`hortus relay enroll --endpoint ${endpoint}\` first, and add the public key that it prints to the relay's configuration.`,
    )
  }
  const consoleHost = consoleHostIn(saved)
  if (consoleHost && !login && !tokenId) editedConfig(ctx.paths, (config) => void Object.assign(config.relay, { enabled: true, endpoint }))
  const publicKey = beginEnrollment(ctx, endpoint, tokenId ?? null, { login, fresh })
  const known = saved.relay.endpoint === endpoint ? saved.relay : null
  return {
    publicKey,
    version,
    relay: { endpoint, ca_bundle: given.ca_bundle ?? known?.ca_bundle ?? null, spki_pin: given.spki_pin ?? known?.spki_pin ?? null },
    login: login ? pendingLogin(ctx) : null,
    names: consoleHost ? { console_host: consoleHost, web_base_domain: saved.web.base_domain } : null,
  }
}

export type Result = { publicKey: string; relay: RelayTarget & { endpoint: string }; answer: Record<string, unknown> }
export type Preview = {
  configFile: string
  instanceId: string
  consoleHost: string
  webBaseDomain: string | null
  changes: SettingChange[]
  terms: TermsOffer | null
}

function planOf(ctx: Ctx, { publicKey, relay, answer }: Result) {
  if (pendingEnrollment(ctx)?.public_key !== publicKey) throw conflict(ANOTHER_ENROLLMENT)
  const names = namesIn(answer, relay.endpoint)
  const change: ConfigChange = (config) => {
    if (consoleHostIn(config) !== names.console_host) config.console.base_url = `https://${names.console_host}`
    config.web.base_domain = names.web_base_domain
    Object.assign(config.relay, relay, { enabled: true })
  }
  const edited = editedConfig(ctx.paths, change)
  return { names, change, edited, terms: termsOf(ctx, edited.relay.acme.directory_url) }
}

export function previewEnrollment(ctx: Ctx, result: Result): Preview {
  const { names, edited, terms } = planOf(ctx, result)
  const settings = ({ console, web, relay }: Config) => ({
    "console.base_url": console.base_url,
    "web.base_domain": web.base_domain,
    "relay.enabled": relay.enabled,
    "relay.endpoint": relay.endpoint,
    "relay.ca_bundle": relay.ca_bundle,
    "relay.spki_pin": relay.spki_pin,
  })
  const before: Record<string, unknown> = settings(savedConfig(ctx.paths))
  const changes = Object.entries(settings(edited)).flatMap(([setting, to]) => (before[setting] === to ? [] : [{ setting, from: before[setting], to }]))
  return { configFile: ctx.paths.config, instanceId: names.instance_id, consoleHost: names.console_host, webBaseDomain: names.web_base_domain, changes, terms }
}

export async function finishEnrollment(ctx: Ctx, result: Result, termsAccepted: string | null): Promise<{ restartNeeded: boolean }> {
  const { names, change, edited, terms } = planOf(ctx, result)
  if (terms && terms.directoryUrl !== termsAccepted) throw conflict(`Nothing was saved, because nobody has accepted the terms of service of ${terms.name} yet.`)
  const now = appliesNow(ctx, change)
  const replaced = activeEnrollment(ctx)
  ctx.db.tx(() => {
    completeEnrollment(ctx, result.publicKey, {
      instanceId: names.instance_id,
      consoleHost: names.console_host,
      webBaseDomain: names.web_base_domain,
      policy: parseInitialPolicy(result.answer, edited.relay.allow_private_endpoint),
    })
    if (terms) acceptAcmeTerms(ctx, terms.directoryUrl)
    clearAlerts(ctx, CLEARED_WHEN_PROVEN)
    if (now) editConfig(ctx, change)
    else editConfigFile(ctx.paths, change)
  })
  for (const name of [replaced?.console_host, replaced?.web_base_domain]) if (name) ctx.runtime.replacedRelayNames.add(name)
  if (!now) ctx.config.relay.enabled = false
  await relayChanged(ctx)
  return { restartNeeded: !now }
}

export function acceptTerms(ctx: Ctx, directoryUrl: string): void {
  if (![ctx.config, savedConfig(ctx.paths)].some(({ relay }) => relay.acme.directory_url === directoryUrl)) {
    throw conflict("relay.acme.directory_url was changed in the meantime. Try again.")
  }
  acceptAcmeTerms(ctx, directoryUrl)
}
