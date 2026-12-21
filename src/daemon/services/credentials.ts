import { z } from "zod"

import { fullImage, imageParts, registryKeysProblem } from "../../shared/services.ts"
import type { Ctx } from "../context.ts"
import { getLabeled, usable } from "../core/acl.ts"
import { credentialEnv } from "../core/resources.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, ServiceRow, WorkspaceRow } from "../db/rows.ts"
import { envSecrets } from "../engine/scrub.ts"
import { conflict } from "../errors.ts"

type Entry = { key: string; value: string; secret: boolean }
type AttachedCredential = { id: string; name: string; confidentiality: CredentialRow["confidentiality"]; env: Entry[] }
type CredentialRefs = Pick<ServiceRow, "credential_ids" | "registry_credential_id">

const authEntry = z.object({
  auth: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  identitytoken: z.string().optional(),
})
const dockerConfig = z.object({ auths: z.record(z.string(), authEntry).refine((auths) => Object.keys(auths).length > 0) })

function dockerAuths(text: string): z.infer<typeof dockerConfig>["auths"] | null {
  try {
    return dockerConfig.parse(JSON.parse(text)).auths
  } catch {
    return null
  }
}

const decodedAuth = (auth: string) => Buffer.from(auth, "base64").toString("utf8")
const passwordOf = (auth: string) => decodedAuth(auth).split(":").slice(1).join(":")

export const dockerConfigProblem = (env: { key: string; value: string }[]): string | null => {
  const config = env.find((entry) => entry.key === "DOCKER_AUTH_CONFIG")
  return config && !dockerAuths(config.value) ? 'DOCKER_AUTH_CONFIG must be JSON like {"auths": {"ghcr.io": {"auth": "…"}}}.' : null
}

export const credentialRefs = (row: CredentialRefs): string[] => [
  ...json<string[]>(row.credential_ids),
  ...(row.registry_credential_id ? [row.registry_credential_id] : []),
]

export const usesPrivateCredential = (ctx: Ctx, rows: CredentialRefs[]): boolean =>
  rows.flatMap(credentialRefs).some((id) => getLabeled(ctx, "credential", id)?.confidentiality === "PRIVATE")

export function attachedCredentials(ctx: Ctx, w: WorkspaceRow, row: CredentialRefs): AttachedCredential[] {
  return [...new Set(credentialRefs(row))].flatMap((id) => {
    const credential = usable(ctx, w, "credential", id) && ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ? AND kind = 'env'", id)
    return credential ? [{ id, name: credential.name, confidentiality: credential.confidentiality, env: credentialEnv(ctx, credential) }] : []
  })
}

export function serviceSecrets(credential: AttachedCredential): string[] {
  const auths = credential.env.filter((entry) => entry.key === "DOCKER_AUTH_CONFIG").flatMap((entry) => Object.values(dockerAuths(entry.value) ?? {}))
  const inner = auths.flatMap((entry) => [entry.auth, entry.auth && passwordOf(entry.auth), entry.password, entry.identitytoken])
  const values = inner.filter((value): value is string => !!value).map((value) => ({ value, secret: true }))
  return envSecrets([...credential.env, ...values])
}

export function registryAuth(ctx: Ctx, w: WorkspaceRow, row: Pick<ServiceRow, "image" | "credential_ids" | "registry_credential_id">): string | null {
  const credential = attachedCredentials(ctx, w, row).find((c) => c.id === row.registry_credential_id)
  if (!credential) return null
  const value = (key: string) => credential.env.find((entry) => entry.key === key)?.value
  const config = value("DOCKER_AUTH_CONFIG")
  if (config) return JSON.stringify({ auths: dockerAuths(config) ?? {} })
  const server = value("REGISTRY_SERVER") || imageParts(fullImage(row.image)).registry
  return JSON.stringify({ auths: { [server]: { auth: Buffer.from(`${value("REGISTRY_USERNAME")}:${value("REGISTRY_PASSWORD")}`).toString("base64") } } })
}

type Proposed = { service?: { name: string; env: { key: string }[]; credentialIds: string[]; registryCredentialId: string | null } }

export function checkServicesAccept(ctx: Ctx, credentialId: string, env: { key: string; value: string }[]): void {
  const services = ctx.db.all<ServiceRow>("SELECT * FROM workspace_services WHERE enabled = 1").map((row) => ({
    name: row.name,
    keys: Object.keys(json<Record<string, string>>(row.env_vars)),
    credentialIds: json<string[]>(row.credential_ids),
    registryCredentialId: row.registry_credential_id,
  }))
  const proposed = ctx.db
    .all<{ payload: string }>("SELECT payload FROM approvals WHERE status = 'pending' AND kind IN ('service_register', 'service_update')")
    .flatMap((row) => {
      const { service } = json<Proposed>(row.payload)
      return service ? [{ ...service, keys: service.env.map((entry) => entry.key) }] : []
    })
  for (const service of [...services, ...proposed]) {
    const clash = service.credentialIds.includes(credentialId) && env.find((entry) => service.keys.includes(entry.key))
    if (clash) throw conflict(`The service ${service.name} uses this credential and already sets ${clash.key} itself. Remove it from one of them.`)
    const problem = service.registryCredentialId === credentialId && (registryKeysProblem(env.map((entry) => entry.key)) ?? dockerConfigProblem(env))
    if (problem) throw conflict(`The service ${service.name} signs in to its image registry with this credential. ${problem}`)
  }
}
