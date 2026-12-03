import { expect, test } from "vitest"
import { Db } from "../src/daemon/db/index.ts"
import { addApproval, addSession, world } from "./helpers.ts"

test("only one approval can be pending per session", () => {
  const { ctx, teamWs, alice } = world()
  const session = addSession(ctx, teamWs, { actor: alice })
  addApproval(ctx, session, "plan_to_execution", {})
  expect(() => addApproval(ctx, session, "add_credential", {})).toThrow(/UNIQUE/)
})

test("scheduled sessions can never wait, halt, or carry an actor", () => {
  const { ctx, teamWs, alice } = world()
  const scheduled = addSession(ctx, teamWs, { scheduled: true })
  expect(() => ctx.db.run("UPDATE sessions SET status = 'waiting' WHERE id = ?", scheduled)).toThrow(/CHECK/)
  expect(() => ctx.db.run("UPDATE sessions SET status = 'classifier_halted' WHERE id = ?", scheduled)).toThrow(/CHECK/)
  expect(() => ctx.db.run("UPDATE sessions SET current_actor_user_id = ? WHERE id = ?", alice.id, scheduled)).toThrow(/CHECK/)
  expect(() => ctx.db.run("UPDATE sessions SET schedule_prompt = '  \n ' WHERE id = ?", scheduled)).toThrow(/CHECK/)
})

test("names, scopes and budgets are constrained", () => {
  const { ctx, teamWs } = world()
  const cred = (scope: string, name: string) =>
    ctx.db.run(
      "INSERT INTO credentials (id, scope, name, kind, confidentiality, encrypted_blob, created, updated) VALUES (?, ?, ?, 'env', 'PRIVATE', x'00', '', '')",
      name + scope,
      scope,
      name,
    )
  expect(() => cred("group:", "ok")).toThrow(/CHECK/)
  expect(() => cred("everyone", "ok")).toThrow(/CHECK/)
  expect(() => cred("global", "bad name")).toThrow(/CHECK/)
  expect(() => cred("global", "")).toThrow(/CHECK/)
  expect(() => ctx.db.run("UPDATE workspaces SET daily_usd = max_daily_usd + 1 WHERE id = ?", teamWs)).toThrow(/CHECK/)
  expect(() => ctx.db.run("INSERT INTO notification_channels (id, owner_kind, owner_id, kind, config_encrypted, events) VALUES ('c', 'user', 'u', 'webhook', x'00', '[]')")).toThrow(/CHECK/)
})

test("a database from another hortus version is refused instead of overwritten", () => {
  const { ctx } = world()
  ctx.db.raw.pragma("user_version = 9")
  expect(() => new Db(ctx.paths.db)).toThrow(/incompatible hortus version/)
})
