import type { ReactNode } from "react"
import { create } from "zustand"

import { api, onUnauthorized } from "./api"
import type { Snapshot } from "./types"

type State = { status: "loading" | "ready" | "unreachable"; snapshot: Snapshot | null; offline: boolean; ended: boolean; drafts: Record<string, unknown> }
export const useStore = create<State>(() => ({ status: "loading", snapshot: null, offline: false, ended: false, drafts: {} }))

let events: EventSource | null = null
let latest = 0
let timer: ReturnType<typeof setTimeout> | undefined

export function disconnect() {
  clearTimeout(timer)
  events?.close()
  events = null
}

export function signedOut(ended = false) {
  latest++
  disconnect()
  useStore.setState({ status: "ready", snapshot: null, offline: false, ended, drafts: {} })
}
onUnauthorized(() => signedOut(useStore.getState().ended || !!useStore.getState().snapshot))

function listen() {
  events?.close()
  events = new EventSource("/api/events")
  const changed = () => {
    clearTimeout(timer)
    timer = setTimeout(() => void refresh(), 150)
  }
  events.addEventListener("ready", changed)
  events.addEventListener("changed", changed)
  events.onopen = () => useStore.setState({ offline: false })
  events.onerror = () => {
    useStore.setState({ offline: true })
    void refresh()
  }
}

export async function refresh(): Promise<void> {
  const request = ++latest
  const r = await api<Snapshot>("GET", "/api/snapshot")
  if (request !== latest) return
  if (!r.ok) {
    if (useStore.getState().status === "loading") useStore.setState({ status: "unreachable" })
    else if (events?.readyState === EventSource.CLOSED) {
      clearTimeout(timer)
      timer = setTimeout(() => void refresh(), 3000)
    }
    return
  }
  useStore.setState({ status: "ready", snapshot: r.value, ended: false })
  if (!events || events.readyState === EventSource.CLOSED) listen()
}

export async function start(): Promise<void> {
  const state = await api<{ authenticated: boolean }>("GET", "/api/auth/state")
  if (state.ok && !state.value.authenticated) signedOut()
  else await refresh()
}

export function retry() {
  useStore.setState({ status: "loading" })
  void start()
}

export const useDb = () => useStore((s) => s.snapshot!)

export function setDraft(key: string, value?: unknown) {
  if (useStore.getState().drafts[key] !== value) useStore.setState((s) => ({ drafts: { ...s.drafts, [key]: value } }))
}

export function useDraft<T>(key: string, initial: T) {
  const value = useStore((s) => s.drafts[key] as T | undefined) ?? initial
  return [value, (next: T) => setDraft(key, next)] as const
}
export const useMe = () => useDb().me

export type ConfirmOptions = {
  title: string
  description?: ReactNode
  confirmText?: string
  cancelText?: string
  destructive?: boolean
  requireText?: string
}
type ConfirmState = { current: (ConfirmOptions & { resolve: (ok: boolean) => void }) | null }
export const useConfirm = create<ConfirmState>(() => ({ current: null }))

export function confirm(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    useConfirm.setState({ current: { ...options, resolve } })
  })
}
