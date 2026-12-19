import { ExternalLinkIcon, EyeIcon, EyeOffIcon, RotateCwIcon } from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { leftSettingText, planLimits } from "@shared/wording"
import { RetryCertificate } from "@/components/relay"
import { Callout, CopyButton, CopyField, Mono, PageHeader, Row, RowButton, Rows, Section, StatusPill, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { useBusy } from "@/hooks/use-busy"
import { acceptRelayTerms, changeRelaySettings, reconnectRelay, turnRelay } from "@/lib/actions"
import type { Failure } from "@/lib/api"
import { calendarDate, plural } from "@/lib/format"
import { certificateStatus, connectionStatus } from "@/lib/relay"
import { confirm, useDb, useMe, type ConfirmOptions } from "@/lib/store"
import type { RelayCertificate, RelaySettings, RelayView, TermsOffer } from "@/lib/types"

const hostOf = (url: string) => new URL(url).hostname
const willBeOn = ({ enabled, restart }: RelayView) => restart?.enabled ?? enabled

function LeftWhenOff({ relay }: { relay: RelayView }) {
  return relay.leftWhenOff.map((left) => <p key={left.setting}>{leftSettingText(left, "hortusd.json")}</p>)
}

function Intro({ relay }: { relay: RelayView | null }) {
  return (
    <PageHeader
      title="Relay"
      description={`A relay is a server on the internet that passes visitors on to this one. With it, people can open the Console and web apps from anywhere, although this server has no public address and no open port.${relay ? "" : " This server doesn't use one yet."}`}
    />
  )
}

function WhoCanRead({ publicApps }: { publicApps: boolean }) {
  return (
    <Section title="What the relay's operator can see">
      <Rows>
        <div className="flex gap-2.5 px-4 py-3.5">
          <EyeOffIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 text-sm">
            <p className="font-medium">Can't read: the Console, private web apps{publicApps ? "" : ", public web apps"} and SSH</p>
            <p className="mt-0.5 text-[0.8125rem] leading-snug text-muted-foreground">
              These stay encrypted all the way between the visitor and this server. The operator sees only which address someone opens, from where, when, and
              how much data flows.
            </p>
          </div>
        </div>
        {publicApps && (
          <div className="flex gap-2.5 px-4 py-3.5">
            <EyeIcon className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
            <div className="min-w-0 text-sm">
              <p className="font-medium">Can read: web apps that are open to anyone</p>
              <p className="mt-0.5 text-[0.8125rem] leading-snug text-muted-foreground">
                The relay serves them itself, so its operator can read and change everything that visitors and these apps send each other, such as passwords
                typed into them. This includes custom domains.
              </p>
            </div>
          </div>
        )}
      </Rows>
      <p className="mt-2 text-xs text-muted-foreground">
        To read the rest, a dishonest operator would have to get certificates for your addresses. Public certificate logs would show that, and for domains that
        you manage, <Mono>hortus relay caa</Mono> prints DNS records that prevent it.
      </p>
    </Section>
  )
}

function NotEnrolled() {
  return (
    <>
      <Intro relay={null} />
      <Section title="Set it up" description="Run one of these commands on the server, as the user that runs hortusd.">
        <div className="space-y-4 rounded-xl border bg-card p-4">
          <div className="space-y-1.5">
            <p className="text-sm font-medium">If you can sign in to the relay in a browser</p>
            <CopyField value="hortus relay login" label="Copy the command for signing in" />
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium">If the relay's operator gave you a token</p>
            <CopyField value="hortus relay enroll --token" label="Copy the command for a token" />
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium">If you run the relay yourself</p>
            <CopyField value="hortus relay enroll" label="Copy the command for a relay of your own" />
          </div>
          <p className="text-[0.8125rem] text-muted-foreground">
            The command asks for the relay's address, shows the new addresses of this server and the settings that change for them, and changes nothing until
            you agree. Afterwards this page shows whether the server can be reached.
          </p>
        </div>
      </Section>
      <WhoCanRead publicApps />
    </>
  )
}

function RestartNote({ relay }: { relay: RelayView }) {
  const db = useDb()
  const me = useMe()
  const { restart, leftWhenOff } = relay
  if (!willBeOn(relay) && leftWhenOff.length) {
    return (
      <div className="mb-6">
        <Callout tone="amber" title="Without the relay, this server needs other addresses">
          <div className="space-y-2 [overflow-wrap:anywhere]">
            <LeftWhenOff relay={relay} />
            <p>If you have already changed the file, this page shows it after the restart.</p>
          </div>
        </Callout>
      </div>
    )
  }
  if (!restart) return null
  const next = restart.consoleUrl.replace(/\/$/, "")
  const moves = next !== db.consoleUrl
  return (
    <div className="mb-6">
      <Callout
        tone="amber"
        title={restart.enabled && !relay.enabled ? "Restart hortusd to start using the relay" : "Restart hortusd to apply the new settings"}
      >
        {moves && (
          <p>
            The Console then moves from {db.consoleUrl} to <strong>{next}</strong>, and everyone signs in again there.{" "}
            {hostOf(next) !== hostOf(db.consoleUrl) &&
              (me.hasPassword ? (
                "Passkeys from here don't work there: sign in with your password, then add a new one."
              ) : (
                <>
                  Your passkeys don't work there, and you have no password.{" "}
                  <Link className="underline underline-offset-2" to="/settings/security">
                    Set a password
                  </Link>{" "}
                  before you restart, or you can't sign in.
                </>
              ))}
          </p>
        )}
        {!moves && "Agents that are working right now are interrupted by a restart."}
      </Callout>
    </div>
  )
}

function Terms({ terms }: { terms: TermsOffer }) {
  const [busy, run] = useBusy()
  return (
    <div className="mb-6">
      <Callout
        tone="amber"
        title={`Accept the terms of ${terms.name}`}
        action={
          <RowButton
            size="sm"
            variant="outline"
            aria-busy={busy}
            onClick={() => void run(async () => void toastResult(await acceptRelayTerms(terms.directoryUrl), "Accepted. hortus now gets its certificates."))}
          >
            Accept
          </RowButton>
        }
      >
        hortus needs certificates so that browsers can open this server's addresses securely, and it gets them from {terms.name}. Without them, nobody can open
        the Console or private web apps through the relay.{" "}
        {terms.termsUrl ? (
          <>
            Read the{" "}
            <a className="underline underline-offset-2" href={terms.termsUrl} target="_blank" rel="noopener noreferrer">
              terms of service
              <span className="sr-only"> (opens in a new tab)</span>
            </a>{" "}
            first.
          </>
        ) : (
          "Read its terms of service first."
        )}
      </Callout>
    </div>
  )
}

const confirmOff = (relay: RelayView) =>
  confirm({
    title: "Stop using the relay?",
    description: (
      <>
        {relay.carriesThisVisit && (
          <p className="font-medium text-foreground">
            You are using the Console through the relay right now. This page stops working as soon as you turn the relay off, and you can't turn it on again
            from here. Only someone on the server can, with <Mono>hortus relay on</Mono>.
          </p>
        )}
        {relay.enabled && (
          <p>
            {relay.endpoint} deletes this server's addresses
            {relay.customDomains ? ` and stops serving its ${plural(relay.customDomains, "custom domain")}` : ""}. Nobody can open the Console, web apps or SSH
            through the relay any more.
          </p>
        )}
        <LeftWhenOff relay={relay} />
      </>
    ),
    confirmText: "Turn off",
    destructive: true,
  })

function Connection({ relay }: { relay: RelayView }) {
  const [busy, run] = useBusy()
  const [refusal, setRefusal] = React.useState<Failure | null>(null)
  const [cutOff, setCutOff] = React.useState<string | null>(null)
  const status = connectionStatus(relay)
  const isOn = willBeOn(relay)
  const isCutOff = cutOff !== null && (!relay.enabled || relay.connectedSince === cutOff)
  const turn = async (on: boolean) => {
    setRefusal(null)
    setCutOff(null)
    const isAsking = relay.enabled || relay.leftWhenOff.length > 0
    if (!on && isAsking && !(await confirmOff(relay))) return
    const r = await turnRelay(on)
    if (!r.ok) setRefusal(r)
    else if (!on && relay.carriesThisVisit) setCutOff(relay.connectedSince)
  }
  return (
    <Section title="Connection">
      <Rows>
        <div className="flex flex-col gap-x-6 gap-y-2 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div role="status" className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
            <StatusPill {...status} />
            <p className="mt-1.5 text-[0.8125rem] leading-snug">{status.detail}</p>
          </div>
          {relay.enabled && !relay.connectedSince && relay.problem && (
            <RowButton
              variant="outline"
              size="sm"
              className="self-start sm:self-center"
              aria-busy={busy}
              onClick={() => void run(async () => void toastResult(await reconnectRelay()))}
            >
              <RotateCwIcon /> Try again now
            </RowButton>
          )}
        </div>
        <Row
          label="Use the relay"
          htmlFor="relay-on"
          description={
            isOn
              ? `When off, ${relay.endpoint} deletes this server's addresses and custom domains.`
              : "When on, this server gets its addresses back. Custom domains come back once the relay has checked their DNS records again."
          }
        >
          <Switch id="relay-on" checked={isOn} aria-disabled={busy || undefined} onCheckedChange={(on) => void run(() => turn(on))} />
        </Row>
      </Rows>
      {refusal && (
        <div role="alert" className="mt-3">
          <Callout tone="rose" title={refusal.code ? "Nothing was changed" : "The server didn't answer"}>
            {refusal.error}
          </Callout>
        </div>
      )}
      {isCutOff && (
        <div role="alert" className="mt-3">
          <Callout tone="amber" title="The relay is off, so this page no longer works">
            You opened it through the relay. To use the relay again, run <Mono>hortus relay on</Mono> on the server.
          </Callout>
        </div>
      )}
      {relay.enabled && relay.connectedSince && relay.problem && (
        <div className="mt-3">
          <Callout tone="amber" title="The relay can be reached, but a newer connection to it failed">
            {relay.problem} The current connection still works, and hortus keeps trying.
          </Callout>
        </div>
      )}
    </Section>
  )
}

type AddressProps = { label: string; url?: string; text: string; certificate: RelayCertificate | undefined; isConnected: boolean }

function Address({ label, url, text, certificate, isConnected }: AddressProps) {
  const id = React.useId()
  const status = certificate && certificateStatus(certificate, isConnected, true)
  return (
    <div className="px-4 py-3.5 text-sm">
      <p id={id} className="flex flex-wrap items-center gap-1.5 font-medium outline-none">
        {label} {status && <StatusPill {...status} />}
        {certificate && <RetryCertificate certificate={certificate} heir={id} />}
      </p>
      <p role="status" className="sr-only">
        {status && `${label}: ${status.label}.`}
      </p>
      <span className="mt-0.5 flex max-w-full items-center gap-0.5">
        <span className="min-w-0 font-mono text-xs break-all">{text}</span>
        {url && <CopyButton text={url} label={`Copy the address of the ${label}`} className="size-6" />}
      </span>
      {status && <p className="mt-0.5 text-[0.8125rem] leading-snug [overflow-wrap:anywhere] text-muted-foreground">{status.detail}</p>}
    </div>
  )
}

function Addresses({ relay }: { relay: RelayView }) {
  const [consoleCertificate, webCertificate] = relay.certificates
  const isConnected = !!relay.connectedSince
  return (
    <Section
      title="Addresses"
      description="Browsers open an address only if it has a certificate. hortus gets and renews them by itself, and the relay gets those of the public apps that it serves."
    >
      <Rows>
        <Address
          label="Console"
          url={`https://${relay.consoleHost}`}
          text={`https://${relay.consoleHost}`}
          certificate={consoleCertificate}
          isConnected={isConnected}
        />
        {relay.webBaseDomain ? (
          <>
            <Address label="Web apps" text={`https://<name>.${relay.webBaseDomain}`} certificate={webCertificate} isConnected={isConnected} />
            {!webCertificate && (
              <p className="px-4 py-3 text-[0.8125rem] text-muted-foreground">
                Each web app has a certificate of its own. Workspace Admins see its state in the list of web apps.
              </p>
            )}
          </>
        ) : (
          <p className="px-4 py-3.5 text-[0.8125rem] text-muted-foreground">
            The relay gave this server no domain for web apps, so it can't host any through the relay. Ask the relay's operator, then enroll this server again.
          </p>
        )}
      </Rows>
    </Section>
  )
}

const NOT_OFFERED: Record<keyof RelaySettings, string> = {
  ssh: "This relay doesn't allow SSH for this server at the moment.",
  publicApps: "This relay doesn't offer this, so it passes public apps on unread, and custom domains aren't possible.",
  sharedCertificate: "This relay doesn't offer this, so each app gets its own certificate, and the names of all apps appear in public certificate logs.",
}

const customDomainsStop = ({ customDomains }: RelayView) =>
  customDomains > 0 && (
    <p>
      {plural(customDomains, "custom domain")} {customDomains === 1 ? "stops" : "stop"} working, because only the relay can serve them. When you let the relay
      serve public apps again, a Workspace Admin has to turn each domain back on by hand.
    </p>
  )

const QUESTIONS: Partial<Record<`${keyof RelaySettings}:${boolean}`, (relay: RelayView) => ConfirmOptions>> = {
  "ssh:false": () => ({
    title: "Turn off SSH through the relay?",
    description: (
      <>
        <p>
          Everyone who is connected over SSH through the relay is disconnected now. If you are one of them, so are you: save your work in open editors first.
        </p>
        <p>SSH connections that reach this server directly aren't affected.</p>
      </>
    ),
    confirmText: "Turn off",
    destructive: true,
  }),
  "publicApps:true": () => ({
    title: "Let the relay serve public apps?",
    description: (
      <p>
        Its operator can then read and change everything that visitors and public web apps send each other. The Console, private apps and SSH stay unreadable
        for it.
      </p>
    ),
    confirmText: "Let it serve them",
  }),
  "publicApps:false": (relay) => ({
    title: "Stop letting the relay serve public apps?",
    description: (
      <>
        {customDomainsStop(relay)}
        <p>hortus gets new certificates for the public apps, so they may be unreachable for a minute or two.</p>
      </>
    ),
    confirmText: "Stop",
    destructive: relay.customDomains > 0,
  }),
  "sharedCertificate:false": () => ({
    title: "Get a certificate for each app?",
    description: (
      <p>
        The names of all web apps, private ones too, are then published in certificate logs that anyone can search. Once a name is in there, it can't be taken
        out again.
      </p>
    ),
    confirmText: "Publish the names",
    destructive: true,
  }),
}

function Choice({ relay, setting, label, children }: { relay: RelayView; setting: keyof RelaySettings; label: string; children: React.ReactNode }) {
  const [busy, run] = useBusy()
  const id = `relay-${setting}`
  const isOn = relay.settings[setting]
  const impossible = setting === "ssh" && !relay.sshServerOn
  const change = async (on: boolean) => {
    const question = relay.enabled && QUESTIONS[`${setting}:${on}`]
    if (question && !(await confirm(question(relay)))) return
    toastResult(await changeRelaySettings({ [setting]: on }))
  }
  return (
    <Row label={label} htmlFor={id} description={children}>
      <Switch
        id={id}
        checked={isOn && !impossible}
        disabled={impossible}
        aria-disabled={busy || undefined}
        onCheckedChange={(on) => void run(() => change(on))}
      />
    </Row>
  )
}

function Choices({ relay }: { relay: RelayView }) {
  const note = (setting: keyof RelaySettings) =>
    relay.notOffered.includes(setting) && <span className="mt-1 block font-medium text-foreground">{NOT_OFFERED[setting]}</span>
  return (
    <Section title="What goes through the relay">
      <Rows>
        <Choice relay={relay} setting="ssh" label="SSH">
          {relay.sshServerOn ? (
            <>
              Members can also reach their workspaces over SSH through the relay. The SSH page of a workspace shows how. The relay's operator can't read these
              connections.
              {note("ssh")}
            </>
          ) : (
            <>
              SSH is turned off on this server. To offer it, set <Mono>ssh.listen</Mono> in hortusd.json and restart hortusd.
            </>
          )}
        </Choice>
        <Choice relay={relay} setting="publicApps" label="Let the relay serve public apps">
          The relay keeps copies of files such as images, which makes these apps faster and takes load off this server, and it can serve custom domains. In
          return, its operator can read what visitors and public apps send each other. When off, it only passes this traffic on and can't read it.
          {note("publicApps")}
        </Choice>
        <Choice relay={relay} setting="sharedCertificate" label="One certificate for all web apps">
          Every certificate is published in logs that anyone can search. A single one for all apps keeps the names of private apps out of them. When off, each
          app gets its own, and the names of all apps can be found there.
          {note("sharedCertificate")}
        </Choice>
      </Rows>
    </Section>
  )
}

const PLAN_NAME: Record<string, string> = { free: "Free plan", paid: "Paid plan" }

function Plan({ relay: { plan } }: { relay: RelayView }) {
  const name = plan.name && PLAN_NAME[plan.name]
  const limits = planLimits(plan).join(", ")
  if (!name && !limits && !plan.upgradeUrl) return null
  return (
    <Section title={name ? "Plan" : "Limits"}>
      <Rows>
        <Row
          label={name || "What this server may use on the relay"}
          description={limits ? `${limits[0]!.toUpperCase()}${limits.slice(1)}.` : "The relay sets no limits."}
        >
          {plan.upgradeUrl && (
            <Button asChild variant="outline" size="sm">
              <a href={plan.upgradeUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLinkIcon /> Change plan
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </Button>
          )}
        </Row>
      </Rows>
      {plan.graceUntil && (
        <div className="mt-3">
          <Callout tone="amber" title="A payment for this plan is overdue">
            Nothing changes until {calendarDate(plan.graceUntil)}. Pay before then, or the relay may reduce what this server can use.
          </Callout>
        </div>
      )}
    </Section>
  )
}

export function Relay() {
  const relay = useDb().admin?.relay
  if (!relay) return <NotEnrolled />
  return (
    <>
      <Intro relay={relay} />
      <RestartNote relay={relay} />
      {relay.terms && <Terms terms={relay.terms} />}
      <Connection relay={relay} />
      {relay.enabled && <Addresses relay={relay} />}
      <Choices relay={relay} />
      <WhoCanRead publicApps={relay.settings.publicApps} />
      <Plan relay={relay} />
      <p className="text-xs text-muted-foreground">
        The relay knows this server as “{relay.instanceId}”. To use another relay, turn this one off, then run <Mono>hortus relay login</Mono> or{" "}
        <Mono>hortus relay enroll --token</Mono> on the server.
      </p>
    </>
  )
}
