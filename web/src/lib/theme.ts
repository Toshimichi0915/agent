import * as React from "react"
import { create } from "zustand"

export type Theme = "system" | "light" | "dark"
const KEY = "hortus-theme"

function read(): Theme {
  try {
    const v = localStorage.getItem(KEY)
    return v === "light" || v === "dark" ? v : "system"
  } catch {
    return "system"
  }
}

function persist(theme: Theme) {
  try {
    localStorage.setItem(KEY, theme)
  } catch {
    return
  }
}

const media = window.matchMedia("(prefers-color-scheme: dark)")
const resolve = (t: Theme): "light" | "dark" => (t === "system" ? (media.matches ? "dark" : "light") : t)

function apply(t: Theme) {
  const dark = resolve(t) === "dark"
  const root = document.documentElement
  root.classList.add("[&_*]:!transition-none")
  root.classList.toggle("dark", dark)
  root.style.colorScheme = dark ? "dark" : "light"
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("[&_*]:!transition-none")))
}

const useThemeStore = create<{ theme: Theme }>(() => ({ theme: read() }))

function setTheme(theme: string) {
  const t: Theme = theme === "light" || theme === "dark" ? theme : "system"
  persist(t)
  useThemeStore.setState({ theme: t })
  apply(t)
}

export function useTheme() {
  return { theme: useThemeStore((s) => s.theme), setTheme }
}

export function useThemeSync() {
  React.useEffect(() => {
    const sync = () => apply(useThemeStore.getState().theme)
    sync()
    media.addEventListener("change", sync)
    return () => media.removeEventListener("change", sync)
  }, [])
}
