import { parentPort, workerData } from "node:worker_threads"
import { convert, type DomNode } from "html-to-text"

import { excerptLine } from "../../shared/exec.ts"

type HtmlJob = { task: "html"; html: string; pageUrl: string }
type SearchJob = { task: "search"; text: string; pattern: string; maxBytes: number; maxMatches: number; contextLines: number }
type Job = HtmlJob | SearchJob

const BASE_SKIP = ["img", "script", "style", "noscript", "svg", "template"]
const CHROME_SKIP = ["nav", "footer", "aside", "header", "[role=navigation]", "[role=banner]", "[role=contentinfo]"]

function absolute(pageUrl: string) {
  return (href: string, _metadata?: unknown, link?: DomNode): string => {
    const written = String(link?.attribs?.href ?? href).trim()
    if (written.startsWith("#")) return ""
    const url = URL.parse(written, pageUrl)
    return url && (url.protocol === "http:" || url.protocol === "https:") ? url.href : href
  }
}

function convertHtml(html: string, pageUrl: string): string {
  const link = { selector: "a", options: { pathRewrite: absolute(pageUrl) } }
  const skip = (tags: string[]) => tags.map((selector) => ({ selector, format: "skip" as const }))
  const stripped = convert(html, {
    wordwrap: false,
    selectors: [
      ...skip(BASE_SKIP),
      ...skip(CHROME_SKIP),
      { selector: "main > header", format: "block" },
      { selector: "article > header", format: "block" },
      link,
    ],
  })
  if (stripped.trim()) return stripped
  return convert(html, { wordwrap: false, selectors: [...skip(BASE_SKIP), link] })
}

function searchText(job: SearchJob) {
  let regex: RegExp
  try {
    regex = new RegExp(job.pattern, "i")
  } catch (error) {
    return { error: `Invalid regular expression: ${(error as Error).message}` }
  }
  const lines = job.text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  const totalLines = lines.length
  const hits: { index: number; at: number }[] = []
  let hasMore = false
  for (let i = 0; i < totalLines; i++) {
    const found = regex.exec(lines[i]!)
    if (!found) continue
    if (hits.length >= job.maxMatches) {
      hasMore = true
      break
    }
    hits.push({ index: i, at: found.index })
  }
  if (!hits.length) return { content: "", shownMatches: 0, totalLines, truncated: false, moreMatches: false }

  const matchAt = new Map(hits.map((h) => [h.index, h.at]))
  const ranges: [number, number][] = []
  for (const hit of hits) {
    const lo = Math.max(0, hit.index - job.contextLines)
    const hi = Math.min(totalLines - 1, hit.index + job.contextLines)
    const prev = ranges.at(-1)
    if (prev && lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi)
    else ranges.push([lo, hi])
  }

  const out: string[] = []
  let used = 0
  let shownMatches = 0
  let capped = hasMore
  for (const [lo, hi] of ranges) {
    const hunk: string[] = []
    let hunkBytes = out.length ? 4 : 0
    let hunkMatches = 0
    let cut = false
    for (let i = lo; i <= hi; i++) {
      const at = matchAt.get(i)
      const shown = excerptLine(lines[i]!, at ?? 0)
      const row = `${String(i + 1).padStart(6)}\t${shown}`
      const add = Buffer.byteLength(row) + (hunk.length ? 1 : 0)
      if ((out.length > 0 || hunk.length > 0) && used + hunkBytes + add > job.maxBytes) {
        cut = true
        break
      }
      hunk.push(row)
      hunkBytes += add
      if (at !== undefined) hunkMatches++
    }
    if (hunkMatches === 0 && out.length > 0) {
      capped = true
      break
    }
    if (hunk.length) {
      if (out.length) out.push("--")
      out.push(...hunk)
      used += hunkBytes
      shownMatches += hunkMatches
    }
    if (cut) {
      capped = true
      break
    }
  }
  return { content: out.join("\n"), shownMatches, totalLines, truncated: capped, moreMatches: hasMore || shownMatches < hits.length }
}

const job = workerData as Job
parentPort!.postMessage(job.task === "search" ? searchText(job) : convertHtml(job.html, job.pageUrl))
