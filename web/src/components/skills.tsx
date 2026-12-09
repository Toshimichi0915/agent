import { cn } from "cn"
import {
  BookOpenIcon,
  CheckIcon,
  EyeIcon,
  FileCode2Icon,
  FileTextIcon,
  FolderIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SparklesIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UploadIcon,
  UserIcon,
} from "lucide-react"
import * as React from "react"
import { Link, useSearchParams } from "react-router"

import { MAX_CUSTOM_INSTRUCTIONS, MAX_SKILL_BODY, parseSkillMd, readCwd, SKILL_NAME, SKILL_NAME_RULE, utf8Bytes, workspacePath } from "@shared/skills"
import { Markdown } from "@/components/chat/markdown"
import { FolderPicker } from "@/components/chat/pickers"
import { DialogForm, FieldBlock, FormDialog } from "@/components/editors"
import { Callout, CopyButton, EmptyState, IconBtn, Mono, PageHeader, Pill, Row, RowMenu, Rows, Section, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon } from "@/components/ui/input-group"
import { Label } from "@/components/ui/label"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useBusy } from "@/hooks/use-busy"
import { deletePersonalSkill, saveMyInstructions, savePersonalSkill, updateWorkspace } from "@/lib/actions"
import { api } from "@/lib/api"
import { bytes, relTime } from "@/lib/format"
import { isWorkspaceAdmin } from "@/lib/perms"
import {
  skillLabel,
  skillLocation,
  useSkillText,
  useWorkspaceFileText,
  useWorkspaceFolders,
  useWorkspaceSkills,
  workspaceFileUrl,
  type SkillText,
} from "@/lib/skills"
import { confirm, useDb } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { DiscoveredSkill, PersonalSkill, PersonalSkillSummary, Workspace } from "@/lib/types"

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`

export function SkillAvailabilityPills({ userInvocable, modelInvocable }: { userInvocable: boolean; modelInvocable: boolean }) {
  if (!modelInvocable && !userInvocable)
    return (
      <Pill tone="amber" title="You can't start it with /, and the agent won't use it on its own.">
        Turned off
      </Pill>
    )
  return (
    <>
      {!modelInvocable && <Pill title="Runs only when someone types its /name. The agent won't use it on its own.">Only with /</Pill>}
      {!userInvocable && <Pill title="Not in the / menu. The agent uses it by itself when it fits the task.">Agent only</Pill>}
    </>
  )
}

function useLast<T>(value: T | null): T | null {
  const [last, setLast] = React.useState(value)
  if (value !== null && value !== last) setLast(value)
  return value ?? last
}

function TextTabs({ text, failure, label }: { text: SkillText | undefined; failure: string | undefined; label: string }) {
  const [tab, setTab] = React.useState("preview")
  if (failure) return <Callout tone="rose">{failure}</Callout>
  if (!text)
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner decorative className="size-4" /> Loading…
      </p>
    )
  return (
    <Tabs value={tab} onValueChange={setTab}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Contents</h3>
        <div className="flex items-center gap-1">
          <CopyButton text={text.raw} label={`Copy ${label}`} />
          <TabsList className="h-7">
            <TabsTrigger value="preview" className="h-6 px-2 text-xs">
              Preview
            </TabsTrigger>
            <TabsTrigger value="raw" className="h-6 px-2 text-xs">
              Raw
            </TabsTrigger>
          </TabsList>
        </div>
      </div>
      <TabsContent value="preview">
        <div className="rounded-xl border bg-background px-4 py-3">
          {text.body.trim() ? <Markdown headingBase={4}>{text.body}</Markdown> : <p className="text-sm text-muted-foreground">Empty.</p>}
        </div>
      </TabsContent>
      <TabsContent value="raw">
        <pre
          tabIndex={0}
          aria-label={`Raw contents of ${label}`}
          className="max-h-96 overflow-auto rounded-xl border bg-muted/50 px-3.5 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap"
        >
          {text.raw}
        </pre>
      </TabsContent>
    </Tabs>
  )
}

const SHEET = "flex flex-col gap-0 p-0 data-[side=right]:w-[min(34rem,100vw)] data-[side=right]:sm:max-w-[34rem]"

export function SkillPreviewSheet({ skill, workspace, onClose }: { skill: DiscoveredSkill | null; workspace: Workspace | null; onClose: () => void }) {
  const db = useDb()
  const shown = useLast(skill)
  const personalId = shown?.source === "personal" ? db.library.skills.find((s) => s.name === shown.name)?.id : undefined
  const target = !shown ? null : personalId ? { personalId } : workspace && shown.path ? { workspaceId: workspace.id, path: shown.path } : null
  const { text, failure } = useSkillText(target)
  const label = shown ? skillLabel(shown) : ""
  return (
    <Sheet open={!!skill} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className={SHEET}>
        {shown && (
          <>
            <SheetHeader className="border-b px-5 py-4">
              <div className="flex flex-wrap items-center gap-1.5 pr-7">
                <SheetTitle className="font-mono text-base">{label}</SheetTitle>
                {shown.argumentHint && <span className="font-mono text-xs text-muted-foreground">{shown.argumentHint}</span>}
              </div>
              <SheetDescription className="text-left">{shown.description || "No description."}</SheetDescription>
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <Pill tone={shown.source === "personal" ? "sky" : "neutral"} icon={shown.source === "personal" ? <UserIcon /> : <SparklesIcon />}>
                  {shown.source === "personal" ? "Personal" : "Workspace"}
                </Pill>
                <SkillAvailabilityPills userInvocable={shown.userInvocable} modelInvocable={shown.modelInvocable} />
              </div>
            </SheetHeader>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <dl className="space-y-1.5 rounded-xl border bg-muted/30 px-3.5 py-3 text-xs">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted-foreground">Comes from</dt>
                  <dd className="min-w-0 truncate text-right font-mono">
                    {shown.source === "personal" ? (
                      <Link to="/settings/instructions" className="font-sans underline underline-offset-2" onClick={onClose}>
                        Your personal library
                      </Link>
                    ) : workspace && shown.path ? (
                      <Link to={workspaceFileUrl(workspace.id, shown.path)} className="underline underline-offset-2" onClick={onClose} title={shown.path}>
                        {shown.path}
                      </Link>
                    ) : (
                      shown.path
                    )}
                  </dd>
                </div>
                {shown.userInvocable && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted-foreground">Start it with</dt>
                    <dd className="font-mono">
                      /{shown.handle}
                      {shown.argumentHint ? ` ${shown.argumentHint}` : ""}
                    </dd>
                  </div>
                )}
              </dl>
              {shown.userInvocable && shown.handle !== shown.name && (
                <Callout title="Another skill has the same name">
                  Type <Mono>/{shown.prefixedHandle}</Mono> to start this one. <Mono>/{shown.name}</Mono> on its own asks you to choose.
                </Callout>
              )}
              <TextTabs text={text} failure={failure} label={label} />
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}

function InstructionPreviewSheet({ path, workspace, onClose }: { path: string | null; workspace: Workspace; onClose: () => void }) {
  const shown = useLast(path)
  const file = useWorkspaceFileText(workspace.id, path)
  return (
    <Sheet open={!!path} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className={SHEET}>
        {shown && (
          <>
            <SheetHeader className="border-b px-5 py-4">
              <SheetTitle className="pr-7 font-mono text-base break-all">{shown}</SheetTitle>
              <SheetDescription className="text-left">Project instructions from the workspace files.</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <div className="flex justify-end">
                <Button asChild size="sm" variant="outline">
                  <Link to={workspaceFileUrl(workspace.id, shown)} onClick={onClose}>
                    Open in Files
                  </Link>
                </Button>
              </div>
              <TextTabs
                text={file.data === undefined ? undefined : { raw: file.data, body: file.data }}
                failure={file.failure?.error}
                label={shown.split("/").at(-1) ?? shown}
              />
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}

function PersonalSkillForm({ skill, importing, onDone }: { skill: PersonalSkill | null; importing: boolean; onDone: () => void }) {
  const [name, setName] = React.useState(skill?.name ?? "")
  const [description, setDescription] = React.useState(skill?.description ?? "")
  const [argumentHint, setArgumentHint] = React.useState(skill?.argumentHint ?? "")
  const [bodyMd, setBodyMd] = React.useState(skill?.bodyMd ?? "")
  const [modelInvocable, setModelInvocable] = React.useState(!skill?.disableModelInvocation)
  const [userInvocable, setUserInvocable] = React.useState(skill?.userInvocable ?? true)
  const [showImport, setShowImport] = React.useState(!skill && importing)
  const [importText, setImportText] = React.useState("")
  const [importError, setImportError] = React.useState<string | null>(null)
  const fileRef = React.useRef<HTMLInputElement>(null)
  const importId = React.useId()

  const applyImport = (raw: string) => {
    const parsed = parseSkillMd(raw, name.trim() || "new-skill")
    if ("error" in parsed) return setImportError(parsed.error)
    setName(parsed.name)
    setDescription(parsed.description)
    setArgumentHint(parsed.argumentHint)
    setBodyMd(parsed.body)
    setModelInvocable(!parsed.disableModelInvocation)
    setUserInvocable(parsed.userInvocable)
    setImportError(null)
    setShowImport(false)
    setImportText("")
    toast.success("The SKILL.md file was copied into the form. Check it, then save.")
  }

  const bodySize = utf8Bytes(bodyMd)
  const clean = name.trim()
  const nameError = clean && !SKILL_NAME.test(clean) ? SKILL_NAME_RULE : null
  const label = userInvocable ? `/${clean}` : clean

  return (
    <DialogForm
      title={skill ? `Edit ${skill.userInvocable ? `/${skill.name}` : skill.name}` : "New personal skill"}
      description="Reusable instructions you start with / or the agent uses by itself, in every workspace you belong to."
      submitLabel={skill ? "Save changes" : "Create skill"}
      canSubmit={!!clean && !!bodyMd.trim() && !!description.trim() && !nameError && bodySize <= MAX_SKILL_BODY}
      save={() =>
        savePersonalSkill(skill?.id ?? null, {
          name: clean,
          description,
          argumentHint,
          bodyMd,
          disableModelInvocation: !modelInvocable,
          userInvocable,
        })
      }
      onSaved={() => {
        toast.success(skill ? `${label} saved` : `${label} created`)
        onDone()
      }}
      onCancel={onDone}
    >
      {showImport ? (
        <div className="space-y-2.5 rounded-lg border bg-muted/40 p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">Import a SKILL.md file</p>
              <p className="text-xs text-muted-foreground">Paste its Markdown, with or without the --- settings at the top, or choose a file.</p>
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
              Choose file
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept=".md,.markdown,.txt"
              hidden
              tabIndex={-1}
              aria-label="SKILL.md file to import"
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ""
                if (file) void file.text().then(applyImport)
              }}
            />
          </div>
          <Textarea
            aria-label="SKILL.md contents"
            aria-invalid={!!importError}
            aria-describedby={importError ? importId : undefined}
            value={importText}
            onChange={(e) => (setImportText(e.target.value), setImportError(null))}
            rows={5}
            className="bg-background font-mono text-xs"
            placeholder={
              "---\nname: review-pr\ndescription: Check a pull request for edge cases\nargument-hint: [branch]\n---\n\nLook at the changes on $ARGUMENTS…"
            }
          />
          {importError && (
            <p id={importId} role="alert" className="text-xs text-destructive">
              {importError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => (setShowImport(false), setImportError(null))}>
              Cancel import
            </Button>
            <Button type="button" size="sm" disabled={!importText.trim()} onClick={() => applyImport(importText)}>
              Fill in the form
            </Button>
          </div>
        </div>
      ) : (
        <Button type="button" variant="outline" size="sm" onClick={() => setShowImport(true)}>
          <UploadIcon /> Import SKILL.md
        </Button>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <FieldBlock
          label="Name"
          htmlFor="skill-name"
          hint={userInvocable ? "Typed after / in a message, for example /tdd." : "Shown to the agent in its list of skills."}
          error={nameError}
        >
          <InputGroup>
            {userInvocable && <InputGroupAddon className="font-mono text-xs font-normal">/</InputGroupAddon>}
            <input
              id="skill-name"
              data-slot="input-group-control"
              value={name}
              onChange={(e) => setName(e.target.value.toLowerCase())}
              placeholder="security-review"
              className="h-full min-w-0 flex-1 bg-transparent px-2.5 font-mono text-[0.8125rem] outline-none placeholder:text-muted-foreground"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </InputGroup>
        </FieldBlock>
        <FieldBlock label="Argument hint (optional)" htmlFor="skill-hint" hint="Shown next to the name in the / menu.">
          <Input
            id="skill-hint"
            value={argumentHint}
            onChange={(e) => setArgumentHint(e.target.value)}
            placeholder="[file or branch]"
            className="font-mono text-[0.8125rem]"
          />
        </FieldBlock>
      </div>

      <FieldBlock label="Description" htmlFor="skill-description" hint="Helps you and the agent tell when to use this skill.">
        <Input
          id="skill-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Check changes for injection, missing access checks and leaked secrets"
          required
        />
      </FieldBlock>

      <FieldBlock
        label="Instructions"
        htmlFor="skill-body"
        hint={
          <>
            {kb(bodySize)} of {MAX_SKILL_BODY / 1024} KB. <Mono>$ARGUMENTS</Mono> is replaced by what&apos;s typed after the name, and <Mono>$1</Mono>–
            <Mono>$9</Mono> by its words.
          </>
        }
        error={bodySize > MAX_SKILL_BODY ? `Shorten the instructions to ${MAX_SKILL_BODY / 1024} KB or less.` : null}
      >
        <Textarea
          id="skill-body"
          value={bodyMd}
          onChange={(e) => setBodyMd(e.target.value)}
          rows={8}
          className="font-mono text-[0.8125rem]"
          placeholder="Step-by-step Markdown instructions for the agent…"
          required
        />
      </FieldBlock>

      <Rows>
        <Row label="The agent can use it by itself" htmlFor="skill-model" description="When off, it runs only when you type its /name.">
          <Switch id="skill-model" checked={modelInvocable} onCheckedChange={setModelInvocable} />
        </Row>
        <Row label="Show in the / menu" htmlFor="skill-user" description="When off, only the agent can use it.">
          <Switch id="skill-user" checked={userInvocable} onCheckedChange={setUserInvocable} />
        </Row>
      </Rows>
      {!modelInvocable && !userInvocable && <Callout tone="amber">With both off, neither you nor the agent can use this skill.</Callout>}
    </DialogForm>
  )
}

function InstructionsEditor({
  id,
  label,
  value,
  placeholder,
  canEdit,
  save,
}: {
  id: string
  label: string
  value: string
  placeholder: string
  canEdit: boolean
  save: (text: string) => Promise<boolean>
}) {
  const [text, setText] = React.useState(value)
  const [busy, run] = useBusy()
  const [base, setBase] = React.useState(value)
  const [changedElsewhere, setChangedElsewhere] = React.useState(false)
  if (value !== base) {
    setBase(value)
    const keep = text !== base && text !== value
    setChangedElsewhere(keep)
    if (!keep) setText(value)
  }
  const dirty = text !== value
  const size = utf8Bytes(text)
  const tooBig = size > MAX_CUSTOM_INSTRUCTIONS
  const sizeId = `${id}-size`
  return (
    <div className="rounded-xl border bg-card p-4">
      <Label htmlFor={id} className="sr-only">
        {label}
      </Label>
      <Textarea
        id={id}
        value={text}
        readOnly={!canEdit}
        onChange={(e) => setText(e.target.value)}
        rows={6}
        placeholder={canEdit ? placeholder : "None."}
        aria-invalid={tooBig}
        aria-describedby={sizeId}
      />
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <p id={sizeId} className={cn("text-xs text-muted-foreground", tooBig && "text-destructive")}>
          {kb(size)} of {MAX_CUSTOM_INSTRUCTIONS / 1024} KB{dirty ? " · not saved yet" : ""}
        </p>
        {canEdit && (
          <div className="flex items-center gap-2">
            {dirty && (
              <Button type="button" variant="ghost" size="sm" onClick={() => setText(value)}>
                Discard
              </Button>
            )}
            <Button type="button" size="sm" disabled={!dirty || tooBig || busy} onClick={() => void run(() => save(text))}>
              <CheckIcon /> Save instructions
            </Button>
          </div>
        )}
      </div>
      <p role="status" className="mt-2 text-xs text-amber-800 empty:mt-0 dark:text-amber-300">
        {changedElsewhere && dirty ? "Someone saved other instructions while you were typing. Saving replaces them with yours; Discard shows theirs." : ""}
      </p>
    </div>
  )
}

function PersonalSkillRow({ skill, onPreview, onEdit }: { skill: PersonalSkillSummary; onPreview: () => void; onEdit: () => void }) {
  const [, run] = useBusy()
  const label = skill.userInvocable ? `/${skill.name}` : skill.name
  const remove = () =>
    run(async () => {
      if (
        await confirm({
          title: `Delete ${label}?`,
          description: "Sessions keep what already ran. From the next message on, the skill can't be used.",
          confirmText: "Delete skill",
          destructive: true,
        })
      )
        toastResult(await deletePersonalSkill(skill.id), `${label} deleted`)
    })
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4" aria-hidden>
        <SparklesIcon />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-sm font-medium">{label}</span>
          {skill.argumentHint && <span className="font-mono text-xs text-muted-foreground">{skill.argumentHint}</span>}
          <SkillAvailabilityPills userInvocable={skill.userInvocable} modelInvocable={!skill.disableModelInvocation} />
        </div>
        <p className="mt-0.5 text-sm text-muted-foreground">{skill.description || "No description"}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">Changed {relTime(skill.updated)}</p>
      </div>
      <Button variant="outline" size="sm" onClick={onPreview} aria-label={`Preview ${label}`}>
        <EyeIcon /> <span className="max-sm:hidden">Preview</span>
      </Button>
      <RowMenu label={`Actions for ${label}`}>
        <DropdownMenuItem onSelect={onEdit}>
          <PencilIcon /> Edit
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={() => void remove()}>
          <Trash2Icon /> Delete
        </DropdownMenuItem>
      </RowMenu>
    </li>
  )
}

const asDiscovered = (skill: PersonalSkillSummary): DiscoveredSkill => ({
  source: "personal",
  name: skill.name,
  scope: "personal",
  handle: skill.name,
  prefixedHandle: `personal:${skill.name}`,
  description: skill.description,
  argumentHint: skill.argumentHint,
  path: null,
  userInvocable: skill.userInvocable,
  modelInvocable: !skill.disableModelInvocation,
})

export function PersonalLibrarySection() {
  const db = useDb()
  const [query, setQuery] = React.useState("")
  const [editing, setEditing] = React.useState<{ skill: PersonalSkill | null; importing: boolean } | null>(null)
  const [open, setOpen] = React.useState(false)
  const [preview, setPreview] = React.useState<DiscoveredSkill | null>(null)
  const [, run] = useBusy()
  const skills = db.library.skills
  const max = db.limits.maxPersonalSkills
  const q = query.trim().toLowerCase()
  const shown = q ? skills.filter((s) => `${s.name} ${s.description} ${s.argumentHint}`.toLowerCase().includes(q)) : skills

  const create = (importing: boolean) => {
    setEditing({ skill: null, importing })
    setOpen(true)
  }
  const edit = (summary: PersonalSkillSummary) =>
    run(async () => {
      const r = await api<PersonalSkill>("GET", `/api/me/skills/${summary.id}`)
      if (!toastResult(r)) return
      setEditing({ skill: r.value, importing: false })
      setOpen(true)
    })

  return (
    <>
      <PageHeader
        title="Instructions & skills"
        description="Your own preferences, and reusable skills you start by typing /name. They follow you into every workspace you use."
      />

      <Section
        title="Personal instructions"
        description="Added to every session while you're the one sending messages. Safety checks treat them as your own words."
      >
        <InstructionsEditor
          id="personal-instructions"
          label="Personal instructions"
          value={db.library.customInstructions}
          canEdit
          placeholder="For example: Answer briefly. Write tests before changing code. Ask before adding a dependency."
          save={async (text) => toastResult(await saveMyInstructions(text), "Personal instructions saved")}
        />
      </Section>

      <Section
        title={`Personal skills (${skills.length} of ${max})`}
        description="Start them with / in any session, or let the agent use them by itself when they fit the task."
        actions={
          <>
            <Button variant="outline" disabled={skills.length >= max} onClick={() => create(true)}>
              <UploadIcon /> Import SKILL.md
            </Button>
            <Button variant="outline" disabled={skills.length >= max} onClick={() => create(false)}>
              <PlusIcon /> New skill
            </Button>
          </>
        }
      >
        {skills.length > 0 && (
          <div className="relative mb-3">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input aria-label="Filter personal skills" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter skills…" className="pl-9" />
          </div>
        )}
        {skills.length === 0 ? (
          <EmptyState
            icon={<SparklesIcon />}
            title="No personal skills yet"
            description="Write steps you repeat, such as /tdd or /security-review, or import a SKILL.md file you already have."
          />
        ) : shown.length === 0 ? (
          <EmptyState icon={<SearchIcon />} title="No matching skills" description={`No skill matches “${query}”.`} />
        ) : (
          <ul className="divide-y rounded-xl border bg-card">
            {shown.map((s) => (
              <PersonalSkillRow key={s.id} skill={s} onPreview={() => setPreview(asDiscovered(s))} onEdit={() => void edit(s)} />
            ))}
          </ul>
        )}
      </Section>

      <Callout>
        Only you can see your personal instructions and skills. When you use one in a group workspace, the other members can see what it added to that session.
      </Callout>

      <FormDialog open={open} onOpenChange={setOpen} className="sm:max-w-2xl">
        {editing && <PersonalSkillForm key={editing.skill?.id ?? "new"} skill={editing.skill} importing={editing.importing} onDone={() => setOpen(false)} />}
      </FormDialog>
      <SkillPreviewSheet skill={preview} workspace={null} onClose={() => setPreview(null)} />
    </>
  )
}

export function WorkspaceInstructionsSettings({ w, admin, member }: { w: Workspace; admin: boolean; member: boolean }) {
  return (
    <>
      <PageHeader
        title="Instructions & skills"
        description="Instructions every session in this workspace follows, on top of the AGENTS.md files and skills in its files."
        actions={
          member && (
            <Button asChild variant="outline">
              <Link to={`/w/${w.id}/instructions`}>See all instructions & skills</Link>
            </Button>
          )
        }
      />
      {!member ? (
        <Callout>Only members of this workspace can see its instructions.</Callout>
      ) : (
        <>
          {!admin && (
            <div className="mb-5">
              <Callout>You can read these instructions. Only a Workspace Admin can change them.</Callout>
            </div>
          )}
          <Section
            title="Workspace instructions"
            description="Added to every session and scheduled run in this workspace. Safety checks treat them as a person's words."
          >
            <InstructionsEditor
              id="workspace-instructions"
              label="Workspace instructions"
              value={w.customInstructions}
              canEdit={admin}
              placeholder="For example: Never push to main directly. Run the tests before opening a pull request."
              save={async (text) => toastResult(await updateWorkspace(w.id, { customInstructions: text }), "Workspace instructions saved")}
            />
          </Section>
          <Section title="Files the agent reads" description="These come from the workspace's files, so anyone who can change the files can change them.">
            <ul className="space-y-2.5 rounded-xl border bg-card p-4 text-sm">
              <li className="flex gap-2.5">
                <FileTextIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span>
                  <Mono>AGENTS.md</Mono> files hold project instructions. The ones on the way to a session&apos;s working folder are read when it starts; the
                  others the first time the agent opens a file in their folder.
                </span>
              </li>
              <li className="flex gap-2.5">
                <SparklesIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span>
                  Skills are folders with a <Mono>SKILL.md</Mono> file in <Mono>.agents/skills/</Mono> or <Mono>.claude/skills/</Mono>, in /workspace and in the
                  session&apos;s working folder (or, for sessions in /workspace, in each top-level folder). Start one by typing <Mono>/name</Mono> at the start
                  of a message.
                </span>
              </li>
              <li className="flex gap-2.5">
                <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span>To stop the agent following a file, edit, rename or delete it in Files.</span>
              </li>
            </ul>
          </Section>
        </>
      )}
    </>
  )
}

function Count({ n, warn }: { n: number; warn?: boolean }) {
  return (
    <span
      className={cn(
        "ml-1 rounded-full px-1.5 text-[0.6875rem] tabular-nums",
        warn ? "bg-amber-500/20 text-amber-900 dark:text-amber-200" : "bg-muted-foreground/15",
      )}
    >
      {n}
    </span>
  )
}

function InstructionList({
  paths,
  sizes,
  workspace,
  onPreview,
}: {
  paths: string[]
  sizes?: Map<string, number>
  workspace: Workspace
  onPreview: (path: string) => void
}) {
  return (
    <ul className="divide-y rounded-xl border bg-card">
      {paths.map((path) => (
        <li key={path} className="flex items-start gap-3 px-4 py-3">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground" aria-hidden>
            <FileTextIcon className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <span className="font-mono text-sm font-medium break-all">{path}</span>
            {sizes?.has(path) && <p className="mt-0.5 text-xs text-muted-foreground">{bytes(sizes.get(path)!)}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="outline" size="sm" onClick={() => onPreview(path)} aria-label={`Preview ${path}`}>
              <EyeIcon /> <span className="max-sm:hidden">Preview</span>
            </Button>
            <IconBtn label={`Open ${path} in Files`} size="icon-sm" asChild>
              <Link to={workspaceFileUrl(workspace.id, path)}>
                <FileCode2Icon />
              </Link>
            </IconBtn>
          </div>
        </li>
      ))}
    </ul>
  )
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="rounded-xl border border-dashed px-4 py-5 text-center text-sm text-muted-foreground">{children}</p>
}

export function WorkspaceInspector({ w }: { w: Workspace }) {
  const db = useDb()
  const admin = isWorkspaceAdmin(db, db.me, w)
  const [params, setParams] = useSearchParams()
  const asked = params.get("cwd") ?? ""
  const cwd = readCwd(asked)
  const setCwd = (next: string) => setParams(next ? { cwd: next } : {}, { replace: true })
  const folders = useWorkspaceFolders(w.id)
  const view = useWorkspaceSkills(w.id, cwd ?? "", { diagnostics: true })
  const [query, setQuery] = React.useState("")
  const [location, setLocation] = React.useState("all")
  const [preview, setPreview] = React.useState<DiscoveredSkill | null>(null)
  const [instruction, setInstruction] = React.useState<string | null>(null)

  const data = view.data
  const skills = React.useMemo(() => data?.skills ?? [], [data])
  const locations = React.useMemo(() => [...new Set(skills.map((s) => skillLocation(s)))].filter((l) => l !== "Personal").sort(), [skills])
  const shownLocation = location === "all" || skills.some((s) => skillLocation(s) === location) ? location : "all"
  const q = query.trim().toLowerCase()
  const shown = skills.filter(
    (s) =>
      (shownLocation === "all" || skillLocation(s) === shownLocation) &&
      (!q || `${s.name} ${s.handle} ${s.description} ${s.path ?? ""}`.toLowerCase().includes(q)),
  )
  const sizes = new Map((data?.instructions ?? []).map((file) => [file.path, file.bytes]))
  const problems = data?.problems ?? []
  const later = data?.laterInstructions ?? []
  const personalCount = skills.filter((s) => s.source === "personal").length
  const custom = (db.library.customInstructions.trim() ? 1 : 0) + (w.customInstructions.trim() ? 1 : 0)

  return (
    <>
      <PageHeader
        title="Instructions & skills"
        description="What the agent follows in this workspace: your personal instructions and skills, the workspace's instructions, and the AGENTS.md files and skills in its files."
        actions={
          <>
            <Button asChild variant="outline">
              <Link to="/settings/instructions">
                <UserIcon /> Personal
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link to={`/settings/workspace/${w.id}/instructions`}>
                <SettingsIcon /> Settings
              </Link>
            </Button>
          </>
        }
      />

      {(!!folders?.length || asked) && (
        <div className="mb-5 flex flex-wrap items-center gap-2 rounded-xl border bg-card px-3 py-2 text-sm">
          <span className="text-muted-foreground">Show what a session gets when it works in</span>
          <FolderPicker workspace={w} folders={folders ?? []} value={cwd ?? ""} onChange={setCwd} />
        </div>
      )}
      {(cwd === null || data?.cwdMissing || view.failure) && (
        <div className="mb-5">
          <Callout tone="amber">
            {cwd === null
              ? "That folder can't be a working folder. Showing /workspace instead."
              : data?.cwdMissing
                ? `${workspacePath(cwd)} doesn't exist, so a session there would work in /workspace. Showing /workspace instead.`
                : view.failure?.error}
          </Callout>
        </div>
      )}

      {!data ? (
        !view.failure && (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner decorative className="size-4" /> Looking through the workspace files…
          </p>
        )
      ) : (
        <Tabs defaultValue="skills">
          <TabsList className="mb-4">
            <TabsTrigger value="skills">
              Skills <Count n={skills.length} />
            </TabsTrigger>
            <TabsTrigger value="instructions">
              Instructions <Count n={data.instructions.length + data.otherInstructions.length + later.length + custom} />
            </TabsTrigger>
            <TabsTrigger value="problems">Problems {problems.length > 0 && <Count n={problems.length} warn />}</TabsTrigger>
          </TabsList>

          <TabsContent value="skills">
            <div className="relative mb-3">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                aria-label="Search skills"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by name, description or path…"
                className="pl-9"
              />
            </div>
            <div className="mb-4 flex flex-wrap gap-1.5" role="group" aria-label="Show skills from">
              {[
                { id: "all", label: `All (${skills.length})` },
                { id: "Personal", label: `Personal (${personalCount})` },
                ...locations.map((l) => ({ id: l, label: l })),
              ].map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  aria-pressed={shownLocation === chip.id}
                  onClick={() => setLocation(chip.id)}
                  className={cn(
                    "inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    shownLocation === chip.id
                      ? "border-foreground/40 bg-muted font-medium text-foreground"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                >
                  {chip.id !== "all" && chip.id !== "Personal" && <FolderIcon className="size-3" aria-hidden />}
                  <span className={cn(chip.id.startsWith("/") && "font-mono")}>{chip.label}</span>
                </button>
              ))}
            </div>
            {shown.length === 0 ? (
              <EmptyState
                icon={<SparklesIcon />}
                title="No skills found"
                description={
                  q ? `No skill matches “${query}”.` : "Add SKILL.md files under .agents/skills/ or .claude/skills/, or create personal skills in your library."
                }
              />
            ) : (
              <ul className="divide-y rounded-xl border bg-card">
                {shown.map((s) => (
                  <li key={s.prefixedHandle} className="flex items-start gap-3 px-4 py-3">
                    <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground" aria-hidden>
                      {s.source === "personal" ? <UserIcon className="size-4" /> : <SparklesIcon className="size-4" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-sm font-medium">{skillLabel(s)}</span>
                        {s.argumentHint && <span className="font-mono text-xs text-muted-foreground">{s.argumentHint}</span>}
                        <SkillAvailabilityPills userInvocable={s.userInvocable} modelInvocable={s.modelInvocable} />
                        {s.userInvocable && s.handle !== s.name && (
                          <Pill title={`Another skill is also called ${s.name}, so this one is started with /${s.prefixedHandle}.`}>
                            Same name as another skill
                          </Pill>
                        )}
                      </div>
                      <p className="mt-0.5 text-sm text-muted-foreground">{s.description || "No description"}</p>
                      <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{s.source === "personal" ? "Your personal library" : s.path}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button variant="outline" size="sm" onClick={() => setPreview(s)} aria-label={`Preview ${skillLabel(s)}`}>
                        <EyeIcon /> <span className="max-sm:hidden">Preview</span>
                      </Button>
                      {s.path && (
                        <IconBtn label={`Open ${s.path} in Files`} size="icon-sm" asChild>
                          <Link to={workspaceFileUrl(w.id, s.path)}>
                            <FileCode2Icon />
                          </Link>
                        </IconBtn>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </TabsContent>

          <TabsContent value="instructions" className="space-y-6">
            <Section title="Custom instructions" description="Always added, whatever the working folder. Safety checks treat them as a person's words.">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border bg-card p-4">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-sm font-medium">
                      <UserIcon className="size-4 text-muted-foreground" aria-hidden /> Your personal instructions
                    </span>
                    <Button asChild variant="ghost" size="xs">
                      <Link to="/settings/instructions" aria-label="Edit your personal instructions">
                        Edit
                      </Link>
                    </Button>
                  </div>
                  <p className="line-clamp-4 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                    {db.library.customInstructions.trim() || "None yet. Add preferences that follow you into every workspace."}
                  </p>
                </div>
                <div className="rounded-xl border bg-card p-4">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-sm font-medium">
                      <BookOpenIcon className="size-4 text-muted-foreground" aria-hidden /> Workspace instructions
                    </span>
                    <Button asChild variant="ghost" size="xs">
                      <Link
                        to={`/settings/workspace/${w.id}/instructions`}
                        aria-label={admin ? "Edit the workspace instructions" : "View the workspace instructions"}
                      >
                        {admin ? "Edit" : "View"}
                      </Link>
                    </Button>
                  </div>
                  <p className="line-clamp-4 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                    {w.customInstructions.trim() || "None for this workspace."}
                  </p>
                </div>
              </div>
            </Section>

            {(data.instructions.length > 0 || data.otherInstructions.length === 0) && (
              <Section
                title="Read when a session starts"
                description={
                  data.cwd
                    ? `AGENTS.md files from /workspace down to ${workspacePath(data.cwd)}, outermost first.`
                    : "The AGENTS.md file in /workspace. When there's none and every top-level folder has the same AGENTS.md (for example git worktrees of one repository), that one is read instead."
                }
              >
                {data.instructions.length ? (
                  <InstructionList paths={data.instructions.map((f) => f.path)} sizes={sizes} workspace={w} onPreview={setInstruction} />
                ) : (
                  <Empty>No AGENTS.md file here.</Empty>
                )}
              </Section>
            )}
            {data.otherInstructions.length > 0 && (
              <Section
                title="Listed when a session starts"
                description="The agent is told these top-level folders have their own AGENTS.md, and reads each one the first time it opens a file in that folder."
              >
                <InstructionList paths={data.otherInstructions} workspace={w} onPreview={setInstruction} />
              </Section>
            )}

            <Section
              title="Read when the agent opens a folder"
              description="The first time the agent reads or changes a file inside one of these folders, that folder's AGENTS.md is added to the conversation. Folders more than three levels deep aren't listed here, but are still read."
            >
              {later.length ? <InstructionList paths={later} workspace={w} onPreview={setInstruction} /> : <Empty>No other AGENTS.md files.</Empty>}
            </Section>
          </TabsContent>

          <TabsContent value="problems">
            {problems.length === 0 ? (
              <EmptyState icon={<CheckIcon />} title="No problems found" description="Every skill here could be read, and no skill hides another." />
            ) : (
              <ul className="divide-y rounded-xl border bg-card">
                {problems.map((p) => (
                  <li key={`${p.path}:${p.problem}`} className="flex items-start gap-3 px-4 py-3">
                    <div
                      className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-800 dark:text-amber-300"
                      aria-hidden
                    >
                      <TriangleAlertIcon className="size-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="font-mono text-sm font-medium break-all">{p.path}</p>
                      <p className="mt-0.5 text-sm text-muted-foreground">{p.problem}</p>
                    </div>
                    <Button asChild variant="outline" size="sm" className="shrink-0">
                      <Link to={workspaceFileUrl(w.id, p.path)} aria-label={`Open ${p.path} in Files`}>
                        Open
                      </Link>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </TabsContent>
        </Tabs>
      )}

      <SkillPreviewSheet skill={preview} workspace={w} onClose={() => setPreview(null)} />
      <InstructionPreviewSheet path={instruction} workspace={w} onClose={() => setInstruction(null)} />
    </>
  )
}
