import { wwwAlias } from "@shared/domains"
import { addressErrorText, certificateErrorReason, certificateErrorText, domainErrorText, wwwErrorText } from "@shared/wording"
import type { Tone } from "@/components/shared"
import { calendarDate, fullTime, isPast, relTime } from "./format"
import type { CustomDomain, CustomDomainStatus, HostingRelay, RelayCertificate, RelayView, WebSite, WwwStatus } from "./types"

export type Status = { tone: Tone; label: string; detail: string; busy?: boolean }

export const isValid = ({ validUntil }: RelayCertificate) => !!validUntil && !isPast(validUntil)

const nextTry = (iso: string | null) => (iso && !isPast(iso) ? `hortus tries again ${relTime(iso)}.` : "hortus is about to try again.")
const ONCE_CONNECTED = "hortus tries again once it is connected to the relay."

export function certificateStatus(certificate: RelayCertificate, isConnected: boolean, forSystemAdmin: boolean): Status {
  const { validUntil, isOrdering, error, retryAt } = certificate
  const isWorking = isValid(certificate)
  if (error && !isOrdering) {
    const next = isConnected ? nextTry(retryAt) : ONCE_CONNECTED
    const failure = forSystemAdmin ? `${certificateErrorText(error)} ${next}` : `${certificateErrorReason(error)} ${next} If this lasts, ask a System Admin.`
    return isWorking
      ? { tone: "amber", label: "Renewal failed", detail: `${failure} The current certificate works until ${calendarDate(validUntil!)}.` }
      : { tone: "rose", label: "No certificate", detail: failure }
  }
  if (isWorking) return { tone: "emerald", label: "Ready", detail: `Certificate valid until ${calendarDate(validUntil!)}. hortus renews it by itself.` }
  if (isOrdering) return { tone: "sky", label: "Getting a certificate", detail: "This usually takes less than a minute.", busy: true }
  const isWaiting = isConnected && !!retryAt && !isPast(retryAt)
  return {
    tone: "neutral",
    label: "No certificate yet",
    detail: isWaiting
      ? `hortus was interrupted while it was getting one. ${nextTry(retryAt)}`
      : "hortus gets one by itself while it is connected to the relay.",
  }
}

export function connectionStatus(relay: RelayView): Status {
  const { endpoint, enabled, connectedSince, problem, leavingSince, restart } = relay
  if (!enabled && restart?.enabled) return { tone: "amber", label: "Restart needed", detail: `This server uses ${endpoint} as soon as hortusd is restarted.` }
  if (enabled && connectedSince) {
    const [consoleCertificate] = relay.certificates
    const address = `https://${relay.consoleHost}`
    return consoleCertificate && isValid(consoleCertificate)
      ? {
          tone: "emerald",
          label: "Connected",
          detail: `Connected to ${endpoint} since ${fullTime(connectedSince)}. People can open the Console from anywhere at ${address}.`,
        }
      : {
          tone: "amber",
          label: "Connected, but not ready",
          detail: `Connected to ${endpoint}, but nobody can open the Console through the relay at ${address} yet, because it has no certificate.`,
        }
  }
  if (enabled && problem) {
    return {
      tone: "rose",
      label: "Not connected",
      detail: `${problem} Until this is solved, nobody can reach this server through the relay. hortus keeps trying by itself.`,
    }
  }
  if (enabled) return { tone: "sky", label: "Connecting", detail: `hortus is connecting to ${endpoint}.`, busy: true }
  if (leavingSince) {
    return {
      tone: "sky",
      label: "Telling the relay",
      detail: `${endpoint} hasn't confirmed yet that it deleted this server's addresses and custom domains. hortus keeps trying for 7 days.${problem ? ` The last attempt failed: ${problem}` : ""}`,
      busy: true,
    }
  }
  return { tone: "neutral", label: "Off", detail: problem ?? "Nobody can reach this server through the relay." }
}

const GETTING_ONE: Status = {
  tone: "sky",
  label: "Getting a certificate",
  detail: "The relay is getting one. This usually takes less than a minute.",
  busy: true,
}

export function addressStatus(site: WebSite, relay: HostingRelay | null, forSystemAdmin: boolean): Status | null {
  if (!relay?.isOn || !site.enabled || !site.relay || site.relay.rejected) return null
  const { edge, certificate } = site.relay
  if (!edge) return certificate && certificateStatus(certificate, relay.isConnected, forSystemAdmin)
  const isActive = edge.status === "active"
  if (edge.error) {
    return {
      tone: isActive ? "amber" : "rose",
      label: isActive ? "Renewal failed" : "No certificate",
      detail: `${addressErrorText(edge.error)}${edge.message ? ` The relay says: ${edge.message}` : ""}`,
    }
  }
  if (!isActive) return GETTING_ONE
  return edge.certNotAfter ? { tone: "emerald", label: "Ready", detail: `Certificate valid until ${calendarDate(edge.certNotAfter)}.` } : null
}

const STOPPED: Partial<Record<CustomDomainStatus, [Tone, string]>> = {
  paused_quota: ["amber", "Paused"],
  blocked: ["rose", "Blocked"],
  error: ["rose", "Stopped"],
  paused_disabled: ["amber", "Paused"],
  paused_private: ["neutral", "Paused"],
}

export function domainStatus(site: WebSite, { status, error, certNotAfter, checkedAt }: CustomDomain, relay: HostingRelay | null): Status {
  const problem = error && domainErrorText(error)
  if (!relay?.isOn) {
    return {
      tone: "neutral",
      label: "Relay is off",
      detail: "This server isn't using its relay, so the domain doesn't work. It comes back when a System Admin turns the relay on again.",
    }
  }
  const [tone, label] = STOPPED[status] ?? ["neutral", ""]
  if (status === "paused_disabled" && !site.enabled) {
    return { tone: "neutral", label, detail: "The app is turned off. Its domain comes back when you turn the app on." }
  }
  if (status === "paused_private")
    return { tone, label, detail: "Only workspace members can open the app. The domain comes back when you open the app to anyone." }
  if (status === "paused_disabled") {
    return {
      tone,
      label,
      detail: relay.noCustomDomains
        ? `${relay.noCustomDomains} Then turn the domain back on here.`
        : "The relay had stopped serving custom domains for this server. It offers them again, so you can turn the domain back on.",
    }
  }
  if (label) return { tone, label, detail: problem ?? "The relay stopped serving this domain. Turn it back on to try again." }
  if (status === "active") {
    if (!relay.isConnected) {
      return { tone: "amber", label: "Not reachable", detail: "This server isn't connected to its relay. The domain works again as soon as it is." }
    }
    if (problem) return { tone: "amber", label: "Needs attention", detail: `The domain still works. ${problem}` }
    const until = certNotAfter ? ` Certificate valid until ${calendarDate(certNotAfter)}.` : ""
    return {
      tone: "emerald",
      label: "Working",
      detail: `The domain leads to this app.${until} Keep its DNS records, so that the relay can renew the certificate.`,
    }
  }
  if (status === "provisioning_tls") {
    return problem
      ? { tone: "rose", label: "No certificate", detail: problem }
      : { ...GETTING_ONE, detail: "The DNS records are right. The relay is getting a certificate, which usually takes less than a minute." }
  }
  return {
    tone: "amber",
    label: "Waiting for DNS",
    detail: checkedAt && problem ? problem : "Add its DNS records. The relay then finds them by itself.",
  }
}

export function wwwStatus(domain: CustomDomain, relay: HostingRelay | null): Status | null {
  const { unicodeDomain: name, wwwRedirect, wwwStatus: status, wwwError, status: main } = domain
  if (!relay?.isOn || !wwwRedirect || status === "disabled" || STOPPED[main]) return null
  const problem = wwwError && wwwErrorText(wwwError)
  if (status === "error") return { tone: "rose", label: "Stopped", detail: problem ?? "The relay stopped redirecting this address." }
  if (status === "active") {
    return problem
      ? { tone: "amber", label: "Needs attention", detail: `The redirect still works. ${problem}` }
      : { tone: "emerald", label: "Working", detail: `${wwwAlias(name)} leads to ${name}.` }
  }
  if (status === "provisioning_tls") return problem ? { tone: "rose", label: "No certificate", detail: problem } : GETTING_ONE
  return {
    tone: "amber",
    label: "Waiting for DNS",
    detail: main === "pending_dns" ? `The relay checks it once ${name} works.` : (problem ?? "Add its DNS record as well."),
  }
}

export const isAccepted = (status: CustomDomainStatus | WwwStatus) => status === "active" || status === "provisioning_tls"

export const isChecking = ({ status, wwwStatus }: CustomDomain) => status === "pending_dns" || (isAccepted(status) && wwwStatus === "pending_dns")

export const canTurnBackOn = ({ enabled, visibility }: WebSite, { status }: CustomDomain) =>
  enabled && visibility === "public" && (status === "paused_disabled" || status === "paused_quota" || status === "blocked" || status === "error")
