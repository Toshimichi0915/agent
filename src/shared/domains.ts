import { SUBDOMAIN_RE } from "./web.ts"

export const MAX_HOST_NAME = 253
export const DOMAIN_PROOF_PREFIX = "_hortus-verify."
const MAX_CUSTOM_DOMAIN = MAX_HOST_NAME - DOMAIN_PROOF_PREFIX.length
const NOT_PUBLIC = ["localhost", "local", "internal", "arpa", "invalid", "test", "example", "example.com", "example.net", "example.org"]

const EXAMPLE = "such as mybrand.com"

type ServerNames = { console: string; web: string | null; relay: string | null }

export const isUnder = (name: string, parent: string) => name.endsWith(`.${parent}`)
export const isAtOrUnder = (name: string, parent: string) => name === parent || isUnder(name, parent)
export const wwwAlias = (domain: string) => `www.${domain}`

export function asciiDomain(typed: string): string | null {
  const name = typed.trim()
  if (/[\s/?#@:\\%]/.test(name)) return null
  const ascii = /[^\x21-\x7e]/.test(name) ? URL.parse(`https://${name}`)?.hostname : name.toLowerCase()
  return ascii?.replace(/\.$/, "") ?? null
}

function reservedProblem(domain: string, { console, web, relay }: ServerNames): string | null {
  const reserved = NOT_PUBLIC.find((name) => isAtOrUnder(domain, name))
  if (reserved) return `Nobody can own a domain under ${reserved}, so it can't work on the internet. Enter a domain you own, ${EXAMPLE}.`
  if (isAtOrUnder(domain, console)) return `${domain} belongs to the Console at ${console}. Choose a domain that isn't under ${console}.`
  if (web && isUnder(domain, web)) return `hortus gives out the addresses under ${web}. Change the app's subdomain instead, or enter a domain of your own.`
  if (relay && isAtOrUnder(domain, relay)) return `${domain} belongs to the Relay at ${relay}. Enter a domain of your own.`
  return null
}

export function customDomainProblem(typed: string, wwwRedirect: boolean, names: ServerNames): string | null {
  if (!typed.trim()) return `Enter a domain, ${EXAMPLE}.`
  if (/[/?#@:\\]/.test(typed)) return `Enter only the domain, ${EXAMPLE}, without https://, a port or a path.`
  const domain = asciiDomain(typed)
  const labels = domain?.split(".") ?? []
  if (!domain || !labels.every((label) => SUBDOMAIN_RE.test(label))) {
    return `This isn't a valid domain. Use letters, digits and hyphens, with a dot between the parts and at most 63 characters in each, ${EXAMPLE}.`
  }
  const ending = labels.at(-1)!
  if (/^\d+$/.test(ending)) return `An IP address can't be a custom domain. Enter a domain, ${EXAMPLE}.`
  const reserved = reservedProblem(domain, names)
  if (reserved) return reserved
  if (labels.length < 2 || ending.length < 2) return `Enter the whole domain with its ending, ${EXAMPLE}.`
  if (domain.length > MAX_CUSTOM_DOMAIN) {
    return `A custom domain can have at most ${MAX_CUSTOM_DOMAIN} characters, and ${domain} has ${domain.length}. Choose a shorter one.`
  }
  if (!wwwRedirect) return null
  if (domain.startsWith("www.")) return `To redirect from www, enter the domain without it: ${domain.slice(4)}. Otherwise turn the redirect from www off.`
  const www = wwwAlias(domain)
  if (domain === names.web) {
    return `${www} is an app address on this server, so it can't redirect. Turn the redirect from www off. To use both names for one app, change its address to www.`
  }
  const isTaken = www === names.web || reservedProblem(www, names)
  return isTaken ? `${www} can't redirect to ${domain}, because hortus or the Relay uses that name. Turn the redirect from www off.` : null
}
