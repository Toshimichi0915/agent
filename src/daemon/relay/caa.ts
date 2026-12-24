import { isAtOrUnder } from "../../shared/domains.ts"
import type { CaaRecord, CaaRecords } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { ApiError, conflict } from "../errors.ts"
import { caaIdentities, configuredAuthority } from "./acme.ts"
import { acmeAccount, activeEnrollment, storedPolicy } from "./store.ts"

const DIRECTORY_MS = 15_000

export async function caaRecords(ctx: Ctx): Promise<CaaRecords> {
  const { relay, web } = ctx.config
  const active = activeEnrollment(ctx)
  if (!active) throw conflict("This server isn't enrolled with a Relay, so it needs no CAA records for one.")
  const { host } = new URL(relay.acme.directory_url)
  const account = acmeAccount(ctx)
  if (!account?.account_url) {
    throw conflict(`hortus has no account at the certificate authority ${host} yet, which CAA records have to name. It gets one with its first certificate.`)
  }
  const signal = AbortSignal.timeout(DIRECTORY_MS)
  const lookUp = async () => caaIdentities(configuredAuthority(ctx), signal)
  const identities = await lookUp().catch((error: Error) => {
    throw new ApiError(502, "unreachable", signal.aborted ? `The certificate authority ${host} didn't answer in time. Try again.` : error.message)
  })
  if (identities.length === 0) throw conflict(`The certificate authority ${host} doesn't say how CAA records name it. Ask it, or look in its documentation.`)

  const records = (authority: CaaRecord["authority"], name: string, tag: CaaRecord["tag"], names: string[], accountUrl: string) =>
    names.map((identity): CaaRecord => ({ name, tag, value: `${identity}; accounturi=${accountUrl}`, authority }))
  const own = (name: string, tag: CaaRecord["tag"]) => records("server", name, tag, identities, account.account_url!)

  const targets = storedPolicy(ctx).edge_dns_targets
  const connection = ctx.runtime.relay?.current
  const usesEdge = relay.l7_public_edge && (connection ? connection.capabilities.has("l7_public_edge") : !!targets)
  const isKnown = !!targets?.acme_account_uri && targets.caa_identities.length > 0
  const relays = (name: string) => (usesEdge && isKnown ? records("relay", name, "issue", targets.caa_identities, targets.acme_account_uri!) : [])
  const base = web.base_domain
  const customDomains = ctx.db
    .all<{ domain: string }>("SELECT domain FROM relay_domains ORDER BY domain")
    .filter(({ domain }) => !base || !isAtOrUnder(domain, base))
  return {
    records: [
      ...own(new URL(ctx.config.console.base_url).hostname, "issue"),
      ...(base ? [...own(base, "issuewild"), ...own(base, "issue"), ...relays(base)] : []),
      ...customDomains.flatMap(({ domain }) => relays(domain)),
    ],
    unknownRelayAuthority: usesEdge && !isKnown,
  }
}
