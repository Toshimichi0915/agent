import { Link, useNavigate, useParams } from "react-router"

import { Composer, ComposerNote } from "@/components/chat/composer"
import { EntrySelect, FolderPicker, ModelsChip, ResourcePicker, type Entry } from "@/components/chat/pickers"
import { TopBar } from "@/components/layout/app-shell"
import { BlockedNotice, envClashes } from "@/components/sessions"
import { NeedsSetup } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { createSession } from "@/lib/actions"
import { isMember, isSysAdmin, isWorkspaceAdmin, usableConnectors, usableCredentials } from "@/lib/perms"
import { startBlocked } from "@/lib/sessions"
import { useWorkspaceFolders } from "@/lib/skills"
import { setDraft, useDb, useDraft, useMe } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { ID } from "@/lib/types"
import { WorkspaceUnavailable } from "@/pages/workspace"

const BLANK: { entry: Entry; credentialIds: ID[]; mcpServerIds: ID[]; cwd?: string } = { entry: "plan", credentialIds: [], mcpServerIds: [], cwd: "" }

export function NewSessionPage() {
  return <NewSession key={useParams().wid} />
}

function NewSession() {
  const db = useDb()
  const me = useMe()
  const navigate = useNavigate()
  const { wid } = useParams()
  const w = db.workspaces.find((x) => x.id === wid)
  const [setup, setSetup] = useDraft(`${wid}:setup`, BLANK)
  const folders = useWorkspaceFolders(w && isMember(db, me, w) ? w.id : null)
  if (!w || !isMember(db, me, w)) return <WorkspaceUnavailable workspace={w} />

  const entry = setup.entry
  const cwd = setup.cwd ?? ""
  const credentialIds = setup.credentialIds.filter((id) => usableCredentials(db, w).some((c) => c.id === id))
  const mcpServerIds = setup.mcpServerIds.filter((id) => usableConnectors(db, w).some((m) => m.id === id))

  const blocked = startBlocked(db, w)
  const direct = entry === "direct_execution"
  const clash = direct && envClashes(db.credentials.filter((c) => credentialIds.includes(c.id))).length > 0
  return (
    <>
      <TopBar>
        <span className="truncate text-sm text-muted-foreground">{w.name}</span>
      </TopBar>
      <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 pb-10">
        <div className="my-auto w-full max-w-2xl py-6">
          <h1 className="mb-6 text-center text-2xl font-semibold tracking-tight sm:text-3xl">What should hortus work on?</h1>
          {w.configInvalid ? (
            <NeedsSetup
              workspace={w}
              action={
                isWorkspaceAdmin(db, me, w) ? (
                  <Button asChild size="sm" variant="outline">
                    <Link to={`/settings/workspace/${w.id}/resources`}>Review</Link>
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <BlockedNotice block={blocked} title="New sessions can't start right now" className="mb-4" />
          )}
          <Composer
            workspace={w}
            draftKey={w.id}
            cwd={cwd}
            planModeHint={entry === "plan"}
            autoFocus
            disabled={!!blocked}
            describedBy="entry-note"
            placeholder={
              direct ? "Describe the task. The agent starts working right away…" : "Describe the task. The agent will research it and propose a plan…"
            }
            toolbar={
              <>
                <EntrySelect value={entry} onChange={(entry) => setSetup({ ...setup, entry })} disabled={!!blocked} />
                {(!!folders?.length || cwd) && (
                  <FolderPicker
                    workspace={w}
                    folders={folders ?? []}
                    value={cwd}
                    onChange={(cwd) => setSetup({ ...setup, cwd })}
                    disabled={!!blocked}
                    showDetailsLink
                  />
                )}
                {direct && (
                  <ResourcePicker
                    workspace={w}
                    credentialIds={credentialIds}
                    mcpServerIds={mcpServerIds}
                    onChange={(credentialIds, mcpServerIds) => setSetup({ ...setup, credentialIds, mcpServerIds })}
                    disabled={!!blocked}
                  />
                )}
                <ModelsChip workspace={w} canChange={isWorkspaceAdmin(db, me, w) || isSysAdmin(me)} />
              </>
            }
            onSubmit={async (text, attachmentIds) => {
              if (clash) {
                toast.error("Two of the selected credentials set the same variable. Untick one of them.")
                return false
              }
              const r = await createSession(w.id, {
                text,
                attachmentIds,
                entryMode: entry,
                credentialIds: direct ? credentialIds : [],
                mcpServerIds: direct ? mcpServerIds : [],
                cwd,
              })
              if (!r.ok) toast.error(r.error)
              else {
                setDraft(`${wid}:setup`)
                navigate(`/w/${w.id}/s/${r.value}`)
              }
              return r.ok
            }}
          />
          <ComposerNote id="entry-note">
            {direct
              ? "Start working: the agent can change files and use the internet right away, with only the access you pick here. It can't read your team's data sources in this mode."
              : "Plan first: the agent only reads and researches, then asks you to approve a plan before it changes anything."}
          </ComposerNote>
        </div>
      </div>
    </>
  )
}
