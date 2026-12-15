import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

function legacyHome(): string {
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true })
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "mig-blobs-"))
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
  mkdirSync(join(dir, "dof_blobs", "dof_1"), { recursive: true })
  writeFileSync(join(dir, "dof_blobs", "dof_1", "abc123"), "hello")
  loadOrCreateMasterKey(join(dir, "master.key"), true)
  return dir
}

test("legacy dof_blobs attachments are still migrated and readable when an empty data_source_blobs directory already exists", async () => {
  const dir = legacyHome()
  mkdirSync(join(dir, "data_source_blobs"), { recursive: true })

  const ctx = createContext(dir)
  try {
    const result = await dataSourceReadAttachment(ctx, "s1", { dataSourceId: "dof_1", docId: "doc-1", attachmentId: "att_1" })
    expect(result.text).toContain("hello")
    expect(existsSync(join(dir, "dof_blobs"))).toBe(false)
  } finally {
    ctx.db.close()
  }
})

test("legacy dof_blobs entries are merged into an existing non-empty data_source_blobs directory without dropping existing blobs", async () => {
  const dir = legacyHome()
  mkdirSync(join(dir, "data_source_blobs", "ds_2"), { recursive: true })
  writeFileSync(join(dir, "data_source_blobs", "ds_2", "def456"), "existing")

  const ctx = createContext(dir)
  try {
    const result = await dataSourceReadAttachment(ctx, "s1", { dataSourceId: "dof_1", docId: "doc-1", attachmentId: "att_1" })
    expect(result.text).toContain("hello")
    expect(readFileSync(join(ctx.paths.dataSourceBlobs, "ds_2", "def456"), "utf8")).toBe("existing")
    expect(existsSync(join(dir, "dof_blobs"))).toBe(false)
  } finally {
    ctx.db.close()
  }
})
