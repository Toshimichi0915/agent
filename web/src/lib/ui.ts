import { create } from "zustand"

import type { ID } from "./types"

const KEY = "hortus-last-workspace"

export function lastWorkspaceId(): ID | null {
  try {
    return localStorage.getItem(KEY)
  } catch {
    return null
  }
}

export function rememberWorkspace(id: ID) {
  try {
    localStorage.setItem(KEY, id)
  } catch {
    return
  }
}

type UiState = { paletteMode: "closed" | "open" | "preview"; paletteVisit: number; shortcutsOpen: boolean; newWorkspaceOpen: boolean }
export const useUi = create<UiState>(() => ({ paletteMode: "closed", paletteVisit: 0, shortcutsOpen: false, newWorkspaceOpen: false }))
export const openPalette = () =>
  useUi.setState((s) => ({ paletteMode: "open", paletteVisit: s.paletteMode === "closed" ? s.paletteVisit + 1 : s.paletteVisit }))
export const closePalette = () => useUi.setState({ paletteMode: "closed" })
export const previewFromPalette = () => useUi.setState({ paletteMode: "preview" })
export const togglePalette = () => (useUi.getState().paletteMode === "open" ? closePalette() : openPalette())
export const openShortcuts = (open = true) => useUi.setState({ shortcutsOpen: open })
export const openNewWorkspace = (open = true) => useUi.setState({ newWorkspaceOpen: open })

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
export const MOD = isMac ? "⌘" : "Ctrl"
