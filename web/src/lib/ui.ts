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

type UiState = { paletteOpen: boolean; shortcutsOpen: boolean; newWorkspaceOpen: boolean }
export const useUi = create<UiState>(() => ({ paletteOpen: false, shortcutsOpen: false, newWorkspaceOpen: false }))
export const openPalette = (open = true) => useUi.setState({ paletteOpen: open })
export const openShortcuts = (open = true) => useUi.setState({ shortcutsOpen: open })
export const openNewWorkspace = (open = true) => useUi.setState({ newWorkspaceOpen: open })

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
export const MOD = isMac ? "⌘" : "Ctrl"
