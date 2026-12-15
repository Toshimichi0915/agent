import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { afterEach, expect, test } from "vitest"

import { createContext } from "../src/daemon/context.ts"
import { dataSourceReadAttachment } from "../src/daemon/core/broker.ts"
import { loadOrCreateMasterKey } from "../src/daemon/crypto.ts"
import { Db, loadMigrations, OLDEST_SCHEMA_VERSION } from "../src/daemon/db/index.ts"

const oldestSchema = readFileSync(new URL(`./fixtures/schema-${OLDEST_SCHEMA_VERSION}.sql`, import.meta.url), "utf8")
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function legacyDbHome(): string {
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true })
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "mig-sym-"))
  dirs.push(dir)
  const path = join(dir, "db.sqlite")
  const raw = new Database(path)
  raw.exec(oldestSchema)
  raw.pragma(`user_version = ${OLDEST_SCHEMA_VERSION}`)
  raw.close()
  new Db(
    path,
    loadMigrations().filter((m) => m.version <= 20),
  ).close()
  const legacy = new Database(path)
  legacy.exec(`
    INSERT INTO users (id, username, role, created) VALUES ('u1', 'alice', 'system_admin', '');
    INSERT INTO workspaces (id, name, owner_kind, owner_id, fs_path, created) VALUES ('w1', 'team', 'user', 'u1', '${join(dir, "ws")}', '');
    INSERT INTO dofs (id, name, kind, confidentiality, integrity, ingest_token_hash, created)
      VALUES ('dof_1', 'handbook', 'push', 'PRIVATE', 'CLEAN', 'deadbeef', '');
    INSERT INTO dof_documents (dof_id, doc_id, title, author, ts, integrity, body, metadata, updated)
      VALUES ('dof_1', 'doc-1', 'Runbook', 'alice', '2026-01-01T00:00:00Z', 'CLEAN', 'See attachment.', '{}', '2026-01-01T00:00:00Z');
    INSERT INTO dof_attachments (id, dof_id, doc_id, filename, mime_type, size_bytes, sha256, blob_path, created)
      VALUES ('att_1', 'dof_1', 'doc-1', 'notes.txt', 'text/plain', 5, 'abc123', 'dof_1/abc123', '');
    INSERT INTO resource_acls (resource_kind, resource_id, principal_kind, principal_id) VALUES ('dof', 'dof_1', 'user', 'u1');
    INSERT INTO workspace_resources (workspace_id, resource_kind, resource_id) VALUES ('w1', 'dof', 'dof_1');
    INSERT INTO sessions (id, workspace_id, initiator_user_id, current_actor_user_id, entry_mode, mode, status, title, created, updated)
      VALUES ('s1', 'w1', 'u1', 'u1', 'plan', 'plan', 'waiting', 'check', '', '');
  `)
  legacy.close()
  loadOrCreateMasterKey(join(dir, "master.key"), true)
  return dir
}

test("blob migration does not delete blobs when dof_blobs and data_source_blobs both symlink to the same directory", async () => {
  const dir = legacyDbHome()
  const shared = join(dir, "shared_blobs")
  mkdirSync(join(shared, "dof_1"), { recursive: true })
  writeFileSync(join(shared, "dof_1", "abc123"), "hello")
  symlinkSync(shared, join(dir, "dof_blobs"))
  symlinkSync(shared, join(dir, "data_source_blobs"))

  const ctx = createContext(dir)
  try {
    const result = await dataSourceReadAttachment(ctx, "s1", { dataSourceId: "dof_1", docId: "doc-1", attachmentId: "att_1" })
    expect(result.text).toContain("hello")
    expect(readFileSync(join(shared, "dof_1", "abc123"), "utf8")).toBe("hello")
    expect(() => lstatSync(join(dir, "dof_blobs"))).toThrow()
  } finally {
    ctx.db.close()
  }
})

test("blob migration does not wipe blobs when data_source_blobs is a symlink to dof_blobs", async () => {
  const dir = legacyDbHome()
  mkdirSync(join(dir, "dof_blobs", "dof_1"), { recursive: true })
  writeFileSync(join(dir, "dof_blobs", "dof_1", "abc123"), "hello")
  symlinkSync(join(dir, "dof_blobs"), join(dir, "data_source_blobs"))

  const ctx = createContext(dir)
  try {
    const result = await dataSourceReadAttachment(ctx, "s1", { dataSourceId: "dof_1", docId: "doc-1", attachmentId: "att_1" })
    expect(result.text).toContain("hello")
    expect(existsSync(join(dir, "dof_blobs"))).toBe(false)
  } finally {
    ctx.db.close()
  }
})

test("blob migration handles a symlinked dof_blobs when data_source_blobs already exists as an empty directory", async () => {
  const dir = legacyDbHome()
  const external = join(dir, "external_blobs")
  mkdirSync(join(external, "dof_1"), { recursive: true })
  writeFileSync(join(external, "dof_1", "abc123"), "hello")
  symlinkSync(external, join(dir, "dof_blobs"))
  mkdirSync(join(dir, "data_source_blobs"), { recursive: true })

  const ctx = createContext(dir)
  try {
    const result = await dataSourceReadAttachment(ctx, "s1", { dataSourceId: "dof_1", docId: "doc-1", attachmentId: "att_1" })
    expect(result.text).toContain("hello")
    expect(() => lstatSync(join(dir, "dof_blobs"))).toThrow()
  } finally {
    ctx.db.close()
  }
})
