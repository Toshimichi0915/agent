import { convert, type DomNode } from "html-to-text"
import { parentPort, workerData } from "node:worker_threads"

const { html, pageUrl } = workerData as { html: string; pageUrl: string }

function absolute(href: string, _metadata?: unknown, link?: DomNode): string {
  const written = String(link?.attribs?.href ?? href).trim()
  if (written.startsWith("#")) return ""
  const url = URL.parse(written, pageUrl)
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url.href : href
}

parentPort!.postMessage(convert(html, { wordwrap: false, selectors: [{ selector: "img", format: "skip" }, { selector: "a", options: { pathRewrite: absolute } }] }))
