import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads"

import { createTools, type FileHandlers, type ToolEnv } from "./tools.ts"

type Scans = Pick<FileHandlers, "grep" | "glob">
type Job = { env: ScanEnv; method: keyof Scans; params: unknown }
export type ScanEnv = Pick<ToolEnv, "workspace" | "uploads" | "forbidden" | "retryStale">

const SCAN_TIMEOUT_MS = 120_000
const SCAN_HEAP_MB = 512

export function createScans(env: ScanEnv, timeoutMs = SCAN_TIMEOUT_MS): Scans {
  const run = (method: keyof Scans) => (params: unknown, signal: AbortSignal) =>
    new Promise<never>((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { env, method, params } satisfies Job,
        resourceLimits: { maxOldGenerationSizeMb: SCAN_HEAP_MB },
      })
      const stop = (message: string) => {
        reject(new Error(message))
        void worker.terminate()
      }
      const timer = setTimeout(() => stop("The search took too long and was stopped. Use a simpler pattern or a narrower path."), timeoutMs)
      signal.addEventListener("abort", () => stop("Cancelled."), { once: true })
      worker.once("message", (reply: { result: never } | { error: string }) => ("error" in reply ? reject(new Error(reply.error)) : resolve(reply.result)))
      worker.once("error", (error: NodeJS.ErrnoException) =>
        reject(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? new Error("The search needed too much memory and was stopped. Use a simpler pattern.") : error),
      )
      worker.once("exit", () => {
        clearTimeout(timer)
        reject(new Error("The search stopped unexpectedly."))
      })
    })
  return { grep: run("grep"), glob: run("glob") }
}

if (!isMainThread) {
  const { env, method, params } = workerData as Job
  const run = createTools({ ...env, env: {} })[method] as (params: unknown, signal: AbortSignal) => Promise<unknown>
  parentPort!.postMessage(
    await run(params, new AbortController().signal).then(
      (result) => ({ result }),
      (error: Error) => ({ error: error.message }),
    ),
  )
}
