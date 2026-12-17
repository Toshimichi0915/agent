import { ContainerIcon } from "lucide-react"
import { Link, useParams, useSearchParams } from "react-router"

import { TopBar } from "@/components/layout/app-shell"
import { ServiceSandboxPanel } from "@/components/service-sandbox"
import { ServicesList, VolumesList } from "@/components/services"
import { Callout, Mono, PageHeader, Section } from "@/components/shared"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { isMember, isSysAdmin, isWorkspaceAdmin } from "@/lib/perms"
import { servicesOf, servicesOn, volumesOf } from "@/lib/services"
import { useDb, useMe } from "@/lib/store"
import type { Workspace } from "@/lib/types"
import { WorkspaceUnavailable } from "@/pages/workspace"

export function ServicesOffNote({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  return (
    <Callout tone="amber" icon={<ContainerIcon />} title="Container services are turned off on this hortus server">
      {servicesOf(db, w.id).length > 0 || volumesOf(db, w.id).length > 0
        ? "The services below don't run. Workspace Admins can still turn them off, delete them and delete volumes. "
        : ""}
      {isSysAdmin(me) ? (
        <>
          To turn them on, set <Mono>services.enabled</Mono> to <Mono>true</Mono> in hortusd.json and restart hortusd.
        </>
      ) : (
        "Ask a System Admin if you need them."
      )}
    </Callout>
  )
}

function GoodToKnow({ w }: { w: Workspace }) {
  const db = useDb()
  return (
    <ul className="list-disc space-y-1.5 rounded-xl border bg-card py-3 pr-4 pl-8 text-[0.8125rem]">
      <li>
        Web apps, Execution sessions, SSH and command checks in this workspace connect to a service at <Mono>name.service.hortus</Mono>. Nothing outside the
        workspace can reach it.
      </li>
      <li>
        Data in a <strong>volume</strong> is kept when a service restarts, its image is updated or the service is deleted. Everything else a service stores is
        lost when it restarts.
      </li>
      <li>hortus doesn't back up volumes. For data you can't lose, make your own copies, for example with a scheduled database dump.</li>
      <li>Services keep running after sessions end, and start again by themselves when the hortus server restarts.</li>
      <li>
        Services can reach the public internet
        {w.serviceAllowInternalEgress ? " and the internal networks this workspace is allowed to reach" : ", but not internal company networks"}.
      </li>
      <li>
        Everyone and everything in this workspace can connect to a service, including agent sessions. Set a password on databases that hold anything sensitive.
      </li>
      {db.serviceSettings.temporaryContainers && (
        <li>
          Only need a container for a moment? <Mono>docker</Mono> and <Mono>docker compose</Mono> work in Execution sessions and over SSH. Those containers and
          their data are gone when the sandbox stops.
        </li>
      )}
    </ul>
  )
}

export function ServicesTabs({ w }: { w: Workspace }) {
  const db = useDb()
  const [params, setParams] = useSearchParams()
  const tab = params.get("tab") === "volumes" ? "volumes" : "services"
  const volumes = volumesOf(db, w.id).length
  return (
    <Tabs
      value={tab}
      onValueChange={(next) =>
        setParams(
          (p) => {
            if (next === "volumes") p.set("tab", next)
            else p.delete("tab")
            return p
          },
          { replace: true },
        )
      }
      className="mb-8 gap-3"
    >
      <TabsList>
        <TabsTrigger value="services" className="px-3">
          Services
        </TabsTrigger>
        <TabsTrigger value="volumes" className="px-3">
          Volumes{volumes > 0 && <span className="text-xs tabular-nums">{volumes}</span>}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="services">
        <ServicesList w={w} />
      </TabsContent>
      <TabsContent value="volumes">
        <VolumesList w={w} />
      </TabsContent>
    </Tabs>
  )
}

export function ServicesPage() {
  const { wid } = useParams()
  const db = useDb()
  const me = useMe()
  const w = db.workspaces.find((x) => x.id === wid)
  if (!w || !isMember(db, me, w)) return <WorkspaceUnavailable workspace={w} />
  const on = servicesOn(db)
  return (
    <>
      <TopBar border>
        <span className="truncate text-sm font-medium">Services & volumes</span>
      </TopBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8">
          <PageHeader
            title="Services & volumes"
            description={`Databases, caches and other containers that keep running for ${w.name}, and the volumes that hold their data.`}
          />
          {!on && (
            <div className="mb-6">
              <ServicesOffNote w={w} />
            </div>
          )}
          <ServicesTabs w={w} />
          <Section>
            <ServiceSandboxPanel w={w} />
          </Section>
          {on && (
            <Section title="Good to know">
              <GoodToKnow w={w} />
              {isWorkspaceAdmin(db, me, w) && (
                <p className="mt-2 text-xs text-muted-foreground">
                  Whether services may reach internal networks is set in{" "}
                  <Link className="underline underline-offset-2" to={`/settings/workspace/${w.id}/services`}>
                    service settings
                  </Link>
                  .
                </p>
              )}
            </Section>
          )}
        </div>
      </div>
    </>
  )
}
