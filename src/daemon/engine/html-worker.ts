import { convert } from "html-to-text"
import { parentPort, workerData } from "node:worker_threads"

parentPort!.postMessage(convert(workerData as string, { wordwrap: false, selectors: [{ selector: "img", format: "skip" }] }))
