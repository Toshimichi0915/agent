import { spawn } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { availableParallelism } from "node:os"

const dir = import.meta.dirname
const timesFile = `${dir}/../../.tmp/e2e-times.json`
const times = (() => {
  try {
    return JSON.parse(readFileSync(timesFile, "utf8"))
  } catch {
    return {}
  }
})()
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".e2e.mjs"))
  .sort((a, b) => (times[b] ?? Infinity) - (times[a] ?? Infinity))
const jobs = Math.max(1, Number(process.env.E2E_JOBS) || Math.ceil((availableParallelism() * 3) / 4))
const LIMIT_MS = 180_000
const started = performance.now()

const runOne = (f) =>
  new Promise((resolve) => {
    const t0 = performance.now()
    const env = { NODE_COMPILE_CACHE: `${dir}/../../.tmp/node-compile-cache`, ...process.env }
    const child = spawn("node", [`${dir}/${f}`], { stdio: ["ignore", "pipe", "pipe"], env, timeout: LIMIT_MS })
    let out = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (out += d))
    child.on("close", (code) => {
      times[f] = Math.round(performance.now() - t0)
      process.stdout.write(times[f] >= LIMIT_MS ? `${out}\nKILLED ${f}: still running after ${LIMIT_MS / 1000} s\n` : out)
      resolve(code === 0 ? null : f)
    })
  })

const queue = [...files]
const failed = (
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      const mine = []
      while (queue.length) mine.push(await runOne(queue.shift()))
      return mine
    }),
  )
)
  .flat()
  .filter(Boolean)
mkdirSync(`${dir}/../../.tmp`, { recursive: true })
writeFileSync(timesFile, JSON.stringify(times, null, 2))
const took = `${Math.round((performance.now() - started) / 1000)}s with ${jobs} at a time`
console.log(failed.length ? `\nFAILED (${took}): ${failed.sort().join(", ")}` : `\nAll ${files.length} e2e scripts passed in ${took}`)
process.exit(failed.length ? 1 : 0)
