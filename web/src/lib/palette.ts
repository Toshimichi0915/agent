import type { ReactNode } from "react"

import { queryItems } from "@shared/search-query"

export type PaletteQuery = { text: string; words: string[]; excludes: string[]; hasOperators: boolean; length: number }

const plain = (text: string) => text.normalize("NFKC").toLowerCase()

export function parsePaletteQuery(raw: string): PaletteQuery {
  const items = queryItems(raw.normalize("NFKC")).map((item) => ({ ...item, text: item.text.replace(/^"|"$/g, "") }))
  const words = items.filter((item) => item.text && (item.kind === "term" || item.kind === "phrase")).map((item) => item.text)
  return {
    text: raw.trim(),
    words,
    excludes: items.filter((item) => item.kind === "exclude").map((item) => item.text),
    hasOperators: items.some((item) => item.kind !== "term"),
    length: [...words.join(" ")].length,
  }
}

export type Destination = {
  id: string
  label: string
  detail?: string
  aliases?: string[]
  keywords?: string[]
  group: "sessions" | "workspaces" | "settings"
  shortcut?: string
  icon: ReactNode
  disabled?: boolean
  open: () => void
}

const MAX_JUMPS = 3

export function matchDestinations(all: Destination[], query: PaletteQuery): { jumps: Destination[]; others: Destination[] } {
  if (!query.words.length) return { jumps: [], others: [] }
  const typed = plain(query.words.join(" "))
  const terms = typed.split(" ")
  const names = (d: Destination) => [d.label, ...(d.aliases ?? [])].map(plain)
  const direct = !query.hasOperators && terms.length <= 3 && query.length >= 2
  const jumps = direct
    ? all
        .filter((d) => names(d).some((name) => name.startsWith(typed)))
        .sort((a, b) => Number(names(b).includes(typed)) - Number(names(a).includes(typed)) || a.label.localeCompare(b.label))
        .slice(0, MAX_JUMPS)
    : []
  const others = all.filter((d) => {
    if (jumps.includes(d)) return false
    const searchable = plain([d.label, ...(d.aliases ?? []), ...(d.keywords ?? []), d.detail ?? ""].join(" "))
    return terms.every((term) => searchable.includes(term)) && !query.excludes.some((word) => searchable.includes(plain(word)))
  })
  return { jumps, others }
}

const CJK = /[぀-ヿ㐀-鿿豈-﫿]/

export function highlightParts(text: string, terms: string[]): { text: string; marked: boolean }[] {
  const wanted = [...new Set(terms)].filter((term) => term.trim().length > 1 || CJK.test(term)).sort((a, b) => b.length - a.length)
  if (!wanted.length) return [{ text, marked: false }]
  const pattern = new RegExp(`(${wanted.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi")
  return text.split(pattern).map((part, i) => ({ text: part, marked: i % 2 === 1 }))
}
