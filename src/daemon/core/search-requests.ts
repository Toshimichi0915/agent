import type { Ctx } from "../context.ts"
import type { UserRow } from "../db/rows.ts"
import { ApiError, conflict, notFound, unauthorized } from "../errors.ts"
import { getUser, getWorkspace, isMember, readableDataSource } from "./acl.ts"

const MAX_CONCURRENT_SEARCHES = 2

export type Visitor = { userId: string; sessionHash: string }
export type AttachmentKey = { dataSourceId: string; docId: string; attachmentId: string }
export type SearchRequest = Visitor & {
  abort: AbortController
  workspaceId?: string
  attachment?: AttachmentKey
}

const tooMany = (message: string) => new ApiError(429, "too_many_searches", message)

export function signedInVisitor(ctx: Ctx, visitor: Visitor): UserRow {
  const session = ctx.db.get("SELECT 1 FROM console_sessions WHERE hash = ? AND user_id = ?", visitor.sessionHash, visitor.userId)
  const user = getUser(ctx, visitor.userId)
  if (!session || !user || user.disabled) throw unauthorized()
  return user
}

export async function admitSearch(ctx: Ctx, visitor: Visitor, workspaceId?: string): Promise<SearchRequest> {
  const { runtime } = ctx
  try {
    await runtime.searchLimiter.consume(visitor.userId)
  } catch {
    throw tooMany("You are searching too often. Wait a moment, then try again.")
  }
  const searches = [...runtime.searchRequests].filter((request) => !request.attachment && request.userId === visitor.userId)
  const older = searches.filter((request) => request.sessionHash === visitor.sessionHash)
  for (const request of older) cancel(ctx, request, conflict("A newer search replaced this one."))
  if (searches.length - older.length >= MAX_CONCURRENT_SEARCHES) throw tooMany("You have other searches running. Wait for them to finish, then try again.")
  return track(ctx, { ...visitor, workspaceId })
}

export function track(ctx: Ctx, request: Omit<SearchRequest, "abort">): SearchRequest {
  const tracked = { ...request, abort: new AbortController() }
  ctx.runtime.searchRequests.add(tracked)
  return tracked
}

function cancel(ctx: Ctx, request: SearchRequest, reason: ApiError): void {
  ctx.runtime.searchRequests.delete(request)
  request.abort.abort(reason)
}

function assertStillAllowed(ctx: Ctx, request: SearchRequest): void {
  signedInVisitor(ctx, request)
  if (request.workspaceId !== undefined) {
    const w = getWorkspace(ctx, request.workspaceId)
    if (!w || !isMember(ctx, request.userId, w)) throw notFound("Workspace")
  }
  if (request.attachment) attachmentFor(ctx, request.userId, request.attachment)
}

export function attachmentFor(ctx: Ctx, userId: string, key: AttachmentKey): { filename: string; sha256: string } {
  const row =
    readableDataSource(ctx, userId, key.dataSourceId) &&
    ctx.db.get<{ filename: string; sha256: string }>(
      "SELECT filename, sha256 FROM data_source_attachments WHERE id = ? AND data_source_id = ? AND doc_id = ?",
      key.attachmentId,
      key.dataSourceId,
      key.docId,
    )
  if (!row) throw notFound("That attachment")
  return row
}

export function recheckSearchRequests(ctx: Ctx): void {
  for (const request of ctx.runtime.searchRequests) {
    try {
      assertStillAllowed(ctx, request)
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      cancel(ctx, request, e)
    }
  }
}
