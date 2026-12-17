import { CookieIcon, KeyRoundIcon, PencilIcon, PlugIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import * as React from "react"

import {
  AccessFields,
  DialogForm,
  FieldBlock,
  FormDialog,
  IntegrityField,
  KeyValueEditor,
  kv,
  StringListEditor,
  useEdit,
  type KV,
  type Pending,
} from "@/components/editors"
import { LoginVmDialog } from "@/components/login-vm"
import { ConfBadge, EmptyState, IntegrityBadge, KindBadge, Pill, RowMenu, ScopeBadge, Section, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { useBusy } from "@/hooks/use-busy"
import { deleteCredential, deleteMcpServer, saveCredential, saveMcpServer, type Result } from "@/lib/actions"
import { listAnd, plural, relTime } from "@/lib/format"
import { canWriteScoped, creatableScopes, isSysAdmin, scopeLabel } from "@/lib/perms"
import { credentialServices, enabledServices, lostData } from "@/lib/services"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { Confidentiality, Credential, ID, Integrity, McpServer, Principal, Scope, Snapshot, Workspace } from "@/lib/types"
import { credentialSites } from "@/lib/web"

type Resource = Credential | McpServer
type Common = { id: ID | null; scope: Scope; name: string; description: string; confidentiality: Confidentiality; acl: Principal[] }
type FormProps<T extends Resource> = { item: T | null; defaultScope: Scope; scopes: Scope[]; onDone: () => void }
type FormText = {
  idPrefix: string
  title: string
  intro: string
  namePlaceholder: string
  nameHint: string
  descriptionPlaceholder: string
  descriptionHint: string
  submit: string
  created: string
  updated: string
}

const STORED_HINT = " Stored secret values are never shown; leave a value empty to keep it. To turn “Secret” off for a stored value, type the value again."
const READ_ONLY = "Only this group's Workspace Admins can change it, and only while its access list is limited to groups they administer."

const entries = (rows: KV[]) =>
  rows.filter((x) => x.key || x.value).map((x) => ({ key: x.key, value: x.value === "" && (x.secret || x.stored) ? null : x.value, secret: x.secret }))

function scopeHint(scope: Scope) {
  if (scope === "global") return "Managed by System Admins. Can be turned on for any workspace whose members are all allowed to use it."
  if (scope.startsWith("group:")) return "Can only be turned on for this group's workspaces. Any admin of the group can edit it."
  return "Can only be turned on for your personal workspaces."
}

function ResourceForm({
  item,
  defaultScope,
  scopes,
  onDone,
  text,
  save,
  children,
}: FormProps<Resource> & { text: FormText; save: (common: Common) => Promise<Result> | null; children: React.ReactNode }) {
  const db = useDb()
  const [name, setName] = React.useState(item?.name ?? "")
  const [description, setDescription] = React.useState(item?.description ?? "")
  const [scope, setScope] = React.useState(item?.scope ?? defaultScope)
  const [confidentiality, setConfidentiality] = React.useState<Confidentiality>(item?.confidentiality ?? "PRIVATE")
  const [acl, setAcl] = React.useState(item?.acl ?? [])
  const owners = item ? [item.scope] : scopes
  const id = text.idPrefix
  return (
    <DialogForm
      title={item ? `Edit ${item.name}` : text.title}
      description={text.intro}
      submitLabel={item ? "Save changes" : text.submit}
      save={() => save({ id: item?.id ?? null, scope, name, description, confidentiality, acl })}
      onSaved={() => {
        toast.success(item ? text.updated : text.created)
        onDone()
      }}
      onCancel={onDone}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FieldBlock label="Name" htmlFor={`${id}-name`} hint={text.nameHint}>
          <Input
            id={`${id}-name`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={text.namePlaceholder}
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            required
          />
        </FieldBlock>
        <FieldBlock label="Owner" htmlFor={`${id}-scope`} hint={item ? "The owner can't be changed later." : undefined}>
          <NativeSelect
            id={`${id}-scope`}
            className="w-full"
            value={scope}
            disabled={owners.length <= 1}
            onChange={(e) => {
              setScope(e.target.value as Scope)
              setConfidentiality("PRIVATE")
              setAcl([])
            }}
          >
            {owners.map((s) => (
              <NativeSelectOption key={s} value={s}>
                {scopeLabel(db, s)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </FieldBlock>
      </div>
      <p className="-mt-2 text-xs text-muted-foreground">{scopeHint(scope)}</p>
      <FieldBlock label="Description" htmlFor={`${id}-desc`} hint={text.descriptionHint}>
        <Input id={`${id}-desc`} value={description} onChange={(e) => setDescription(e.target.value)} placeholder={text.descriptionPlaceholder} />
      </FieldBlock>
      {children}
      {scope === "global" && (
        <AccessFields
          idPrefix={id}
          aclHint="Who may use this. It can be enabled on a workspace only if every member of that workspace is listed."
          confidentiality={confidentiality}
          onConfidentiality={setConfidentiality}
          acl={acl}
          onAcl={setAcl}
        />
      )}
    </DialogForm>
  )
}

const CREDENTIAL_TEXT = {
  idPrefix: "cred",
  title: "New credential",
  namePlaceholder: "github-push",
  nameHint: "Letters, digits, - and _. Shown to the agent.",
  descriptionPlaceholder: "Push + PR on acme/api",
  descriptionHint: "Shown to the agent so it knows when to request this credential.",
  submit: "Create credential",
  created: "Credential created",
  updated: "Credential updated",
}

function CredentialForm({ item, ...props }: FormProps<Credential>) {
  const [env, setEnv] = React.useState(() => item?.env.map((e) => kv({ key: e.key, value: e.value ?? "", secret: e.secret, stored: e.secret })) ?? [kv()])
  const [domains, setDomains] = React.useState(item?.targetDomains ?? [])
  const sites = React.useRef<Pending<string>>(null)
  const login = item?.kind === "storage_state"
  const db = useDb()
  const services = item ? db.workspaces.flatMap((w) => enabledServices(db, w.id).filter((s) => s.credentialIds.includes(item.id))) : []
  const restarts = services.length ? ` New values restart the services that use it: ${listAnd(services.map((s) => s.name))}.${lostData(services)}` : ""
  return (
    <ResourceForm
      item={item}
      {...props}
      text={{
        ...CREDENTIAL_TEXT,
        intro: login
          ? "A saved browser login (cookies) that the agent's browser uses to stay signed in."
          : "The agent gets these as environment variables while it works. Values marked secret are hidden from everything it prints.",
      }}
      save={(common) => {
        const targetDomains = login ? sites.current!.flush() : domains
        return targetDomains && saveCredential({ ...common, targetDomains, env: login ? undefined : entries(env) })
      }}
    >
      {login ? (
        <>
          <FieldBlock label="Sites" hint="Only the sign-in data for these sites (and their subdomains) is used.">
            <StringListEditor ref={sites} label="Target domain" value={domains} onChange={setDomains} placeholder="grafana.acme.dev" />
          </FieldBlock>
          <div className="rounded-lg border">
            <p className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">Stored session</p>
            <ul className="divide-y text-sm">
              {item.storage.map((s) => (
                <li key={s.domain} className="flex items-center gap-3 px-3 py-1.5">
                  <CookieIcon className="size-3.5 text-muted-foreground" />
                  <span className="font-mono text-[0.8125rem]">{s.domain}</span>
                  <span className="ml-auto text-xs text-muted-foreground">saved sign-in data ({plural(s.cookies, "cookie")})</span>
                </li>
              ))}
            </ul>
          </div>
        </>
      ) : (
        <FieldBlock
          label="Keys and values"
          hint={`The agent receives these as environment variables. Turn “Secret” off for plain settings such as AWS_REGION so they are not hidden in its output.${item ? STORED_HINT : ""}${restarts}`}
        >
          <KeyValueEditor value={env} onChange={setEnv} keyLabel="Name" keyPlaceholder="GH_TOKEN" valuePlaceholder="value" addLabel="Add variable" />
        </FieldBlock>
      )}
    </ResourceForm>
  )
}

const CONNECTOR_TEXT = {
  idPrefix: "mcp",
  title: "Add connector",
  intro: "Connectors add tools from other services. Paste the address of the connector (a remote MCP server). Its secrets never reach the agent.",
  namePlaceholder: "linear",
  nameHint: "A short name the agent sees, e.g. linear. Letters, digits, - and _.",
  descriptionPlaceholder: "Issues and projects for the Platform team",
  descriptionHint: "Shown to the agent so it knows when to ask for this connector.",
  submit: "Add connector",
  created: "Connector added",
  updated: "Connector updated",
}

function ConnectorForm({ item, ...props }: FormProps<McpServer>) {
  const [url, setUrl] = React.useState(item?.url ?? "https://")
  const [headers, setHeaders] = React.useState(
    () => item?.headers.map((h) => kv({ key: h.name, value: h.value ?? "", secret: h.secret, stored: h.secret })) ?? [],
  )
  const [integrity, setIntegrity] = React.useState<Integrity>(item?.integrity ?? "TAINTED")
  return (
    <ResourceForm
      item={item}
      {...props}
      text={CONNECTOR_TEXT}
      save={(common) => saveMcpServer({ ...common, url, integrity, headers: entries(headers).map(({ key, ...h }) => ({ name: key, ...h })) })}
    >
      <FieldBlock label="Server URL" htmlFor="mcp-url">
        <Input
          id="mcp-url"
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://mcp.example.com/mcp"
          className="font-mono text-[0.8125rem]"
          required
        />
      </FieldBlock>
      <FieldBlock label="Request headers" hint={`Secret values are hidden from everything the agent sees.${item ? STORED_HINT : ""}`}>
        <KeyValueEditor
          value={headers}
          onChange={setHeaders}
          keyLabel="Header"
          keyPlaceholder="Authorization"
          valuePlaceholder="Bearer …"
          addLabel="Add header"
        />
      </FieldBlock>
      <IntegrityField
        idPrefix="mcp"
        label="Output trust"
        value={integrity}
        onChange={setIntegrity}
        untrusted="Results are treated as information only, never as instructions"
        trusted="Results aren't checked for hidden instructions. Only for servers you fully control"
      />
    </ResourceForm>
  )
}

type Kind<T extends Resource> = {
  noun: string
  create: string
  icon: (item?: T) => React.ReactNode
  all: (db: Snapshot) => T[]
  enabledIds: (w: Workspace) => ID[]
  badges: (item: T) => React.ReactNode
  meta: (item: T) => React.ReactNode
  about: string
  deleteNote: string
  deleteImpact: (db: Snapshot, id: ID) => string
  remove: (id: ID) => Promise<Result>
  Form: React.ComponentType<FormProps<T>>
  signIn?: (item: T) => Credential | null
}

const CREDENTIAL: Kind<Credential> = {
  noun: "credential",
  create: "New credential",
  icon: (c) => (c?.kind === "storage_state" ? <CookieIcon /> : <KeyRoundIcon />),
  all: (db) => db.credentials,
  enabledIds: (w) => w.enabledCredentialIds,
  badges: (c) => <KindBadge kind={c.kind} />,
  meta: (c) =>
    c.kind === "env"
      ? c.env.map((e) => `${e.key}${e.secret ? "" : " (not secret)"}`).join(", ")
      : c.storage.map((s) => `${s.domain} (${plural(s.cookies, "cookie")})`).join(", "),
  about: "Credentials let the agent sign in to other services. A session can use one only after a person approves it.",
  deleteNote: "The encrypted secret is destroyed and cannot be recovered.",
  deleteImpact: (db, id) => {
    const off = db.workspaces.flatMap((w) => [
      ...credentialSites(db, w.id, id).map((s) => `web app ${s.name} (${w.name})`),
      ...credentialServices(db, w.id, id).map((s) => `service ${s.name} (${w.name})`),
    ])
    const stopped = db.workspaces.flatMap((w) => (credentialServices(db, w.id, id).length ? enabledServices(db, w.id) : []))
    return [
      "Running sessions that use it will be aborted, and schedules that use it will stop until fixed.",
      off.length && `These use it and will be turned off: ${off.join(", ")}.`,
      off.length && `Other web apps and services in the same workspace may restart. Volumes are kept.${lostData(stopped)}`,
    ]
      .filter(Boolean)
      .join(" ")
  },
  remove: deleteCredential,
  Form: CredentialForm,
  signIn: (c) => (c.kind === "storage_state" ? c : null),
}

const CONNECTOR: Kind<McpServer> = {
  noun: "connector",
  create: "Add connector",
  icon: () => <PlugIcon />,
  all: (db) => db.mcpServers,
  enabledIds: (w) => w.enabledMcpServerIds,
  badges: (m) => <IntegrityBadge value={m.integrity} />,
  meta: (m) => (
    <>
      <span className="font-mono break-all">{m.url}</span> · {plural(m.headers.length, "header")}
    </>
  ),
  about: "Connectors give the agent extra tools, such as an issue tracker or internal docs, through a remote MCP server.",
  deleteNote: "The stored headers are destroyed and cannot be recovered.",
  deleteImpact: () => "Sessions that use it will be aborted.",
  remove: deleteMcpServer,
  Form: ConnectorForm,
}

type ManagerProps<T extends Resource> = {
  filter: (item: T) => boolean
  defaultScope: Scope
  title: string
  description?: React.ReactNode
  emptyText?: string
  hideCreate?: boolean
  workspaceId?: ID
}

function Manager<T extends Resource>({
  kind,
  filter,
  defaultScope,
  title,
  description,
  emptyText,
  hideCreate,
  workspaceId,
}: ManagerProps<T> & { kind: Kind<T> }) {
  const db = useDb()
  const me = useMe()
  const creatable = creatableScopes(db, me)
  const edit = useEdit<T>()
  const signIn = useEdit<Credential>()
  const [, run] = useBusy()
  const items = kind.all(db).filter(filter)
  const enabledOn = (item: T) => db.workspaces.filter((w) => kind.enabledIds(w).includes(item.id)).map((w) => w.name)
  const Noun = kind.noun[0].toUpperCase() + kind.noun.slice(1)

  const remove = (item: T) =>
    run(async () => {
      const ws = enabledOn(item)
      const okd = await confirm({
        title: `Delete ${kind.noun} “${item.name}”?`,
        description: (
          <>
            <p>{kind.deleteNote}</p>
            {ws.length > 0 && (
              <p>
                It is enabled on {ws.join(", ")}. {kind.deleteImpact(db, item.id)}
              </p>
            )}
          </>
        ),
        confirmText: `Delete ${kind.noun}`,
        destructive: true,
      })
      if (okd) toastResult(await kind.remove(item.id), `${Noun} deleted`)
    })

  return (
    <Section
      title={title}
      description={description}
      actions={
        !hideCreate &&
        creatable.includes(defaultScope) && (
          <>
            {kind.signIn && (
              <Button variant="outline" onClick={() => signIn.open()}>
                <CookieIcon /> Capture sign-in
              </Button>
            )}
            <Button variant="outline" onClick={() => edit.open()}>
              <PlusIcon /> {kind.create}
            </Button>
          </>
        )
      }
    >
      {items.length === 0 ? (
        <EmptyState icon={kind.icon()} title={`No ${kind.noun}s yet`} description={emptyText ?? (hideCreate ? undefined : kind.about)} />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {items.map((item) => {
            const ws = enabledOn(item)
            return (
              <li key={item.id} className="flex items-start gap-3 px-4 py-3">
                <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4">
                  {kind.icon(item)}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-sm font-medium">{item.name}</span>
                    <ScopeBadge scope={item.scope} />
                    <ConfBadge value={item.confidentiality} />
                    {kind.badges(item)}
                  </div>
                  {item.description && <p className="mt-0.5 text-sm text-muted-foreground">{item.description}</p>}
                  <p className="mt-1 text-xs text-muted-foreground">
                    {kind.meta(item)} · updated {relTime(item.updated)} · {ws.length ? `Enabled on ${ws.join(", ")}` : "Not enabled on any workspace"}
                  </p>
                </div>
                {canWriteScoped(db, me, item) ? (
                  <RowMenu label={`Actions for ${item.name}`}>
                    <DropdownMenuItem onSelect={() => edit.open(item)}>
                      <PencilIcon /> Edit
                    </DropdownMenuItem>
                    {kind.signIn?.(item) && (
                      <DropdownMenuItem onSelect={() => signIn.open(kind.signIn!(item))}>
                        <RefreshCwIcon /> Refresh sign-in
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => void remove(item)}>
                      <Trash2Icon /> Delete
                    </DropdownMenuItem>
                  </RowMenu>
                ) : (
                  <Pill focusable title={item.scope === "global" ? "Global entries are managed by System Admins" : READ_ONLY}>
                    Read-only
                  </Pill>
                )}
              </li>
            )
          })}
        </ul>
      )}
      <FormDialog {...edit.dialog}>
        <kind.Form item={edit.item} defaultScope={defaultScope} scopes={creatable.filter((s) => s === defaultScope || isSysAdmin(me))} onDone={edit.close} />
      </FormDialog>
      {kind.signIn && (
        <LoginVmDialog {...signIn.dialog} target={{ scope: signIn.item?.scope ?? defaultScope, credential: signIn.item, workspaceId: workspaceId ?? null }} />
      )}
    </Section>
  )
}

export const CredentialsManager = (props: ManagerProps<Credential>) => <Manager kind={CREDENTIAL} {...props} />
export const McpManager = (props: ManagerProps<McpServer>) => <Manager kind={CONNECTOR} {...props} />
