import { abortable, sleep, waitAtMost } from "../abortable.ts"
import type { Ctx } from "../context.ts"
import { nowIso } from "../crypto.ts"
import type { RelayDns01RecordRow } from "../db/rows.ts"
import { RequestError, type RelayConnection } from "./connection.ts"

const KEPT_MS = 300_000
const MAX_PROPAGATION_MS = 60_000
const FIRST_STEP_MS = 5_000
const CLEAR_ALL_MS = 2_000
const FINAL = ["dns01_unsupported", "dns01_invalid_request"]

export class Dns01Records {
  readonly #ctx: Ctx
  readonly #current: () => RelayConnection | null
  readonly #inUse = new Map<string, Promise<unknown>>()
  readonly #clearing = new Map<string, Promise<void>>()
  readonly #retries = new Map<string, NodeJS.Timeout>()
  #retrying = true

  constructor(ctx: Ctx, current: () => RelayConnection | null) {
    this.#ctx = ctx
    this.#current = current
  }

  async publish(target: RelayDns01RecordRow["target"], value: string, signal: AbortSignal): Promise<void> {
    while (this.#clearing.has(value)) await abortable(this.#clearing.get(value)!, signal)
    const connection = this.#connection()
    if (!connection) throw new RequestError("closed", "The connection to the relay was lost.")
    const mayBeLeft = !!this.#ctx.db.get("SELECT 1 FROM relay_dns01_records WHERE txt_value = ?", value)
    this.#ctx.db.run("INSERT OR REPLACE INTO relay_dns01_records (target, txt_value, created) VALUES (?, ?, ?)", target, value, nowIso())
    clearTimeout(this.#retries.get(value))
    this.#retries.delete(value)
    const published = connection.request("ACME_DNS01_SET", { target, txt_value: value })
    this.#inUse.set(value, published)
    try {
      const { propagated_hint_ms } = await abortable(published, signal)
      await sleep(Math.min(propagated_hint_ms, MAX_PROPAGATION_MS), signal)
    } catch (error) {
      if (error instanceof RequestError && error.kind === "refused" && !mayBeLeft) this.#forget(value)
      else void published.catch(() => {}).then(() => this.#inUse.get(value) === published && this.withdraw(value))
      throw error
    }
  }

  withdraw(value: string): void {
    this.#inUse.delete(value)
    this.#clearUnused()
  }

  routesAccepted(connection: RelayConnection): void {
    this.#retrying = true
    if (connection.capabilities.has("dns01_wildcard")) return this.#clearUnused()
    this.#stopRetrying()
    this.#ctx.db.run("DELETE FROM relay_dns01_records")
  }

  async clearAll(): Promise<void> {
    this.#retrying = false
    this.#stopRetrying()
    this.#inUse.clear()
    this.#clearUnused()
    if (this.#clearing.size > 0) await waitAtMost(CLEAR_ALL_MS, Promise.all(this.#clearing.values()))
  }

  #connection(): RelayConnection | null {
    const connection = this.#current()
    return connection?.capabilities.has("dns01_wildcard") ? connection : null
  }

  #clearUnused(): void {
    for (const record of this.#ctx.db.all<RelayDns01RecordRow>("SELECT * FROM relay_dns01_records")) {
      const { txt_value } = record
      if (!this.#inUse.has(txt_value) && !this.#clearing.has(txt_value) && !this.#retries.has(txt_value)) this.#clear(record, FIRST_STEP_MS)
    }
  }

  #clear(record: RelayDns01RecordRow, step: number): void {
    const { target, txt_value, created } = record
    if (Date.now() >= Date.parse(created) + KEPT_MS) return this.#forget(txt_value)
    const connection = this.#connection()
    if (!connection) return
    const cleared = connection.request("ACME_DNS01_CLEAR", { target, txt_value }).then(
      () => {
        this.#clearing.delete(txt_value)
        this.#forget(txt_value)
      },
      ({ kind, code }: RequestError) => {
        this.#clearing.delete(txt_value)
        if (FINAL.includes(code ?? "")) return this.#forget(txt_value)
        if (kind !== "closed") return this.#retryClearing(record, step)
        if (this.#connection() !== connection) this.#clear(record, step)
      },
    )
    this.#clearing.set(txt_value, cleared)
  }

  #retryClearing(record: RelayDns01RecordRow, step: number): void {
    if (!this.#retrying) return
    const retry = () => {
      this.#retries.delete(record.txt_value)
      this.#clear(record, step * 2)
    }
    this.#retries.set(record.txt_value, setTimeout(retry, Math.random() * step))
  }

  #stopRetrying(): void {
    this.#retries.forEach((timer) => clearTimeout(timer))
    this.#retries.clear()
  }

  #forget(value: string): void {
    this.#inUse.delete(value)
    this.#ctx.db.run("DELETE FROM relay_dns01_records WHERE txt_value = ?", value)
  }
}
