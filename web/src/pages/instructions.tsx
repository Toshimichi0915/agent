import { useParams } from "react-router"

import { TopBar } from "@/components/layout/app-shell"
import { WorkspaceInspector } from "@/components/skills"
import { isMember } from "@/lib/perms"
import { useDb, useMe } from "@/lib/store"
import { WorkspaceUnavailable } from "@/pages/workspace"

export function InstructionsPage() {
  const { wid } = useParams()
  const db = useDb()
  const me = useMe()
  const w = db.workspaces.find((x) => x.id === wid)
  if (!w || !isMember(db, me, w)) return <WorkspaceUnavailable workspace={w} />
  return (
    <>
      <TopBar border>
        <span className="truncate text-sm font-medium">{w.name}</span>
        <span className="truncate text-sm text-muted-foreground max-sm:hidden">/ Instructions & skills</span>
      </TopBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-8">
          <WorkspaceInspector key={w.id} w={w} />
        </div>
      </div>
    </>
  )
}
