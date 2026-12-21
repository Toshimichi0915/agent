import { GlobeIcon } from "lucide-react"
import { Link, useParams } from "react-router"

import { TopBar } from "@/components/layout/app-shell"
import { Callout, Mono, PageHeader, Section } from "@/components/shared"
import { WebSandboxPanel, WebSitesList } from "@/components/web"
import { isMember, isSysAdmin, isWorkspaceAdmin } from "@/lib/perms"
import { useDb, useMe } from "@/lib/store"
import type { Workspace } from "@/lib/types"
import { hostingOn, sitesOf } from "@/lib/web"
import { WorkspaceUnavailable } from "@/pages/workspace"

export function HostingOffNote({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const hasApps = sitesOf(db, w.id).length > 0
  const relay = db.admin?.relay
  return (
    <Callout tone="amber" icon={<GlobeIcon />} title="Web hosting is turned off on this hortus server">
      {hasApps ? "The apps below aren't reachable. Workspace Admins can still turn them off or delete them. " : ""}
      {relay?.enabled && !relay.webBaseDomain ? (
        "The Relay gave this server no domain for web apps. Ask the Relay's operator for one, then enroll this server again."
      ) : isSysAdmin(me) ? (
        <>
          To turn it on, set <Mono>web.base_domain</Mono> in hortusd.json and restart hortusd.
        </>
      ) : (
        "Ask a System Admin if you need it."
      )}
    </Callout>
  )
}

function RelayDownNote() {
  const relay = useDb().webHosting.relay
  const me = useMe()
  if (!relay?.isOn || relay.isConnected) return null
  return (
    <div className="mb-6">
      <Callout tone="amber" title="This server isn't connected to its Relay">
        Nobody can open these apps through the Relay until it is connected again. hortus keeps trying by itself.{" "}
        {isSysAdmin(me) && (
          <Link className="underline underline-offset-2" to="/settings/admin/relay">
            See what is wrong
          </Link>
        )}
      </Callout>
    </div>
  )
}

function GoodToKnow({ w }: { w: Workspace }) {
  const { relay } = useDb().webHosting
  const atEdge = relay?.isOn && relay.servesPublicApps
  return (
    <ul className="list-disc space-y-1.5 rounded-xl border bg-card py-3 pr-4 pl-8 text-[0.8125rem]">
      <li>
        Apps open to <strong>Workspace members</strong> ask visitors to sign in to hortus, then only let in members of this workspace
        {relay?.isOn ? ", over an end-to-end encrypted connection whose keys stay on your server" : ""}. Apps open to <strong>Anyone with the link</strong> need
        no sign-in.
      </li>
      {atEdge && (
        <li>
          Public apps are delivered through the Relay edge with automatic HTTPS, compression, and configurable caching. Restarting an app or its web sandbox
          clears its edge cache automatically, or a Workspace Admin can clear it from the app's menu.
        </li>
      )}
      {atEdge && relay.servesCustomDomains && (
        <li>
          Workspace Admins can attach a custom domain to any public app. While a custom domain is active, the default address asks search engines not to index
          it so your custom domain stays the primary result.
        </li>
      )}
      <li>
        Apps run the files in <Mono>/workspace</Mono> directly. After you or the agent change an app's code, restart the app to load the change.
      </li>
      <li>Apps keep running after sessions end, and start again by themselves when the hortus server restarts.</li>
      <li>
        Apps can reach the public internet
        {w.webAllowInternalEgress ? " and the internal networks this workspace is allowed to reach" : ", but not internal company networks"}. They can't reach
        other hortus apps.
      </li>
      <li>
        If an app writes to a database file such as SQLite, don't change that file from a session or over SSH at the same time. Stop the app first, or go
        through the app.
      </li>
      <li>
        Anything in this workspace, including other apps and agent sessions, can read the files and secrets an app uses. Keep sensitive apps in their own
        workspace.
      </li>
    </ul>
  )
}

export function WebAppsPage() {
  const { wid } = useParams()
  const db = useDb()
  const me = useMe()
  const w = db.workspaces.find((x) => x.id === wid)
  if (!w || !isMember(db, me, w)) return <WorkspaceUnavailable workspace={w} />
  const hosting = hostingOn(db)
  return (
    <>
      <TopBar border>
        <span className="truncate text-sm font-medium">Web apps</span>
      </TopBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8">
          <PageHeader title="Web apps" description={`Run web apps, APIs and dashboards from the files of ${w.name}, each at its own address.`} />
          {!hosting && (
            <div className="mb-6">
              <HostingOffNote w={w} />
            </div>
          )}
          {hosting && <RelayDownNote />}
          <Section title="Apps">
            <WebSitesList w={w} />
          </Section>
          {hosting && (
            <>
              <Section>
                <WebSandboxPanel w={w} />
              </Section>
              <Section title="Good to know">
                <GoodToKnow w={w} />
                {isWorkspaceAdmin(db, me, w) && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Whether apps may reach internal networks is set in{" "}
                    <Link className="underline underline-offset-2" to={`/settings/workspace/${w.id}/web`}>
                      web app settings
                    </Link>
                    .
                  </p>
                )}
              </Section>
            </>
          )}
        </div>
      </div>
    </>
  )
}
