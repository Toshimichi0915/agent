import { cn } from "cn"
import { CheckIcon, ChevronDownIcon, CpuIcon, FolderGit2Icon, FolderIcon, KeyRoundIcon, MapIcon, ZapIcon } from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { LLM_ROLE_LABELS, LLM_ROLES } from "@shared/llm"
import { BAD_CWD, readCwd, workspacePath } from "@shared/skills"
import { ACCESS_NOTE, ResourceChecklist } from "@/components/sessions"
import { Button } from "@/components/ui/button"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { usableConnectors, usableCredentials } from "@/lib/perms"
import { workspacePreset } from "@/lib/presets"
import { instructionsUrl } from "@/lib/skills"
import { useDb } from "@/lib/store"
import type { CreateSessionBody, ID, Workspace, WorkspaceFolder } from "@/lib/types"

export type Entry = NonNullable<CreateSessionBody["entryMode"]>
export type SessionSetup = { entry: Entry; credentialIds: ID[]; mcpServerIds: ID[]; cwd?: string }
export const BLANK_SETUP: SessionSetup = { entry: "plan", credentialIds: [], mcpServerIds: [], cwd: "" }

const ENTRY = {
  plan: { label: "Plan first", icon: MapIcon, about: "The agent only reads and researches. Nothing changes until you approve its plan. Best for most tasks." },
  direct_execution: {
    label: "Start working",
    icon: ZapIcon,
    about: "The agent changes files and uses the internet right away, without a plan. It can't read your team's data sources.",
  },
} as const

export function EntrySelect({ value, onChange, disabled }: { value: Entry; onChange: (v: Entry) => void; disabled?: boolean }) {
  const current = ENTRY[value]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          disabled={disabled}
          className="rounded-full px-2.5 text-muted-foreground hover:text-foreground"
          aria-label={`How to start: ${current.label}`}
        >
          <current.icon /> {current.label} <ChevronDownIcon className="opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80 max-w-[calc(100vw-2rem)]">
        <DropdownMenuLabel className="text-xs text-muted-foreground">How should this session start?</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as Entry)}>
          {(Object.keys(ENTRY) as Entry[]).map((key) => {
            const entry = ENTRY[key]
            return (
              <DropdownMenuRadioItem key={key} value={key} className="items-start gap-2.5 py-2">
                <entry.icon className="mt-0.5" />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{entry.label}</span>
                  <span className="block text-xs text-muted-foreground">{entry.about}</span>
                </span>
              </DropdownMenuRadioItem>
            )
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ResourcePicker({
  workspace,
  credentialIds,
  mcpServerIds,
  onChange,
  disabled,
}: {
  workspace: Workspace
  credentialIds: ID[]
  mcpServerIds: ID[]
  onChange: (c: ID[], m: ID[]) => void
  disabled?: boolean
}) {
  const db = useDb()
  const count = credentialIds.length + mcpServerIds.length
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          disabled={disabled}
          className={cn("rounded-full px-2.5 text-muted-foreground hover:text-foreground", count > 0 && "text-foreground")}
          aria-label={`Credentials and connectors: ${count} selected`}
        >
          <KeyRoundIcon /> {count === 0 ? "None selected" : `${count} selected`} <ChevronDownIcon className="opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-labelledby="access-picker-title"
        aria-describedby="access-picker-about"
        className="max-h-[60svh] w-[min(24rem,calc(100vw-2rem))] overflow-y-auto"
      >
        <p id="access-picker-title" className="mb-0.5 text-sm font-medium">
          Give this session access to
        </p>
        <p id="access-picker-about" className="mb-3 text-xs text-muted-foreground">
          {ACCESS_NOTE}
        </p>
        <ResourceChecklist
          credentials={usableCredentials(db, workspace)}
          connectors={usableConnectors(db, workspace)}
          credentialIds={credentialIds}
          mcpServerIds={mcpServerIds}
          onChange={onChange}
        />
      </PopoverContent>
    </Popover>
  )
}

export function ModelsChip({ workspace, canChange }: { workspace: Workspace; canChange: boolean }) {
  const db = useDb()
  const preset = workspacePreset(db, workspace)
  const agent = preset.models.agent?.model
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          className="max-w-48 rounded-full px-2.5 text-muted-foreground hover:text-foreground"
          aria-label={agent ? `AI models: ${preset.name} preset, agent ${agent}` : `AI models: ${preset.name} preset, not configured`}
        >
          <CpuIcon /> <span className="truncate">{agent ?? "Not configured"}</span> <ChevronDownIcon className="opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-labelledby="models-chip-title" className="w-[min(20rem,calc(100vw-2rem))] p-0">
        <div className="border-b px-3 py-2.5">
          <p id="models-chip-title" className="text-sm font-medium break-all">
            {preset.name}
          </p>
          <p className="text-xs text-muted-foreground">
            {preset.id === workspace.modelPresetId ? "Model preset chosen for this workspace" : "This workspace uses the default model preset"}
          </p>
        </div>
        <dl className="space-y-1.5 px-3 py-2.5 text-xs">
          {LLM_ROLES.map((role) => {
            const m = preset.models[role]
            return (
              <div key={role} className="flex justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{LLM_ROLE_LABELS[role]}</dt>
                <dd className="min-w-0 truncate font-mono" title={m ? `${m.provider} / ${m.model}` : "Not configured"}>
                  {m ? m.model : "Not configured"}
                </dd>
              </div>
            )
          })}
        </dl>
        <div className="border-t px-3 py-2">
          <Link to={`/settings/workspace/${workspace.id}/models`} className="text-xs font-medium underline-offset-2 hover:underline">
            {canChange ? "Change in workspace settings" : "See workspace AI model settings"}
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function FolderPicker({
  workspace,
  folders,
  value,
  onChange,
  disabled,
  showDetailsLink,
}: {
  workspace: Workspace
  folders: WorkspaceFolder[]
  value: string
  onChange: (cwd: string) => void
  disabled?: boolean
  showDetailsLink?: boolean
}) {
  const titleId = React.useId()
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const typed = query.trim() ? readCwd(query) : ""
  const q = (typed ?? query).toLowerCase()
  const shown = q ? folders.filter((f) => f.path.toLowerCase().includes(q)) : folders
  const custom = typed && !folders.some((f) => f.path === typed) ? typed : null
  const label = !value ? "/workspace" : value.length > 24 ? `…${value.slice(-23)}` : value
  const choose = (cwd: string) => {
    onChange(cwd)
    setOpen(false)
    setQuery("")
  }
  return (
    <Popover open={open} onOpenChange={(next) => (setOpen(next), next || setQuery(""))}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          disabled={disabled}
          className={cn("max-w-48 rounded-full px-2.5 text-muted-foreground hover:text-foreground", value && "text-foreground")}
          aria-label={`Working folder: ${workspacePath(value)}`}
          title={workspacePath(value)}
        >
          <FolderIcon /> <span className="truncate font-mono text-[0.8125rem]">{label}</span> <ChevronDownIcon className="opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-labelledby={titleId} className="w-[min(22rem,calc(100vw-2rem))] p-0">
        <div className="border-b px-3 py-2.5">
          <p id={titleId} className="text-sm font-medium">
            Working folder
          </p>
          <p className="text-xs text-muted-foreground">
            The agent starts here and follows this folder&apos;s AGENTS.md and skills. It can still open files anywhere in /workspace.
          </p>
        </div>
        <Command shouldFilter={false}>
          <CommandInput value={query} onValueChange={setQuery} placeholder="Search or type a folder path…" aria-label="Search folders or type a path" />
          <CommandList className="max-h-64">
            <CommandEmpty className="px-3 py-4 text-center text-xs text-muted-foreground">
              {typed === null ? BAD_CWD : "No folder matches. Type its path, for example packages/api."}
            </CommandEmpty>
            {!q && (
              <CommandGroup>
                <CommandItem value="/workspace" onSelect={() => choose("")}>
                  <FolderIcon />
                  <span className="min-w-0 flex-1">
                    <span className="block font-mono text-[0.8125rem]">/workspace</span>
                    <span className="block text-xs text-muted-foreground">Everything. Best for work across several repositories.</span>
                  </span>
                  {value === "" && <CheckIcon className="text-foreground" />}
                </CommandItem>
              </CommandGroup>
            )}
            {(shown.length > 0 || custom) && (
              <CommandGroup heading={q ? undefined : "Folders"}>
                {custom && (
                  <CommandItem value={`typed:${custom}`} onSelect={() => choose(custom)}>
                    <FolderIcon />
                    <span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem]">{workspacePath(custom)}</span>
                    {value === custom && <CheckIcon className="text-foreground" />}
                  </CommandItem>
                )}
                {shown.map((f) => (
                  <CommandItem key={f.path} value={f.path} onSelect={() => choose(f.path)}>
                    {f.git ? <FolderGit2Icon /> : <FolderIcon />}
                    <span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem]" title={workspacePath(f.path)}>
                      {f.path}
                    </span>
                    {f.git && <span className="text-[0.6875rem] text-muted-foreground">git</span>}
                    {value === f.path && <CheckIcon className="text-foreground" />}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
        {showDetailsLink && (
          <div className="border-t px-3 py-2 text-xs">
            <Link to={instructionsUrl(workspace.id, value)} className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
              See the AGENTS.md files and skills {value ? `in ${workspacePath(value)}` : "a session gets"} →
            </Link>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
