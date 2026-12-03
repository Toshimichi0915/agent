import { spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"

const dir = import.meta.dirname
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".e2e.mjs"))
  .sort((a, b) => (b === "console.e2e.mjs") - (a === "console.e2e.mjs") || a.localeCompare(b))
const failed = files.filter((f) => spawnSync("node", [`${dir}/${f}`], { stdio: "inherit" }).status !== 0)
console.log(failed.length ? `\nFAILED: ${failed.join(", ")}` : `\nAll ${files.length} e2e scripts passed`)
process.exit(failed.length ? 1 : 0)
