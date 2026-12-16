export type QueryItem = { kind: "term" | "phrase" | "or" | "exclude"; text: string; isPhrase: boolean }

export function queryItems(query: string): QueryItem[] {
  return (query.match(/-?"[^"]+"|\S+/g) ?? []).map((piece) => {
    if (piece === "OR") return { kind: "or", text: piece, isPhrase: false }
    if (piece.startsWith('-"') && piece.endsWith('"') && piece.length > 3) return { kind: "exclude", text: piece.slice(2, -1), isPhrase: true }
    if (piece.startsWith('"') && piece.endsWith('"') && piece.length > 2) return { kind: "phrase", text: piece.slice(1, -1), isPhrase: true }
    if (/^-(?![-\d])/.test(piece) && /[\p{L}\p{N}]/u.test(piece)) return { kind: "exclude", text: piece.slice(1), isPhrase: false }
    return { kind: "term", text: piece, isPhrase: false }
  })
}
